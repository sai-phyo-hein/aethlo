/**
 * Planner — the extra step that Plan mode runs after the normal answer.
 *
 * Ask mode stops at the synthesizer. Plan mode runs the same pipeline (always
 * the full graph route, never the fast path) and then this step, which turns
 * the question, the answer and the retrieved evidence into a structured
 * action plan for a community problem: a priority-ordered list of actions,
 * each with steps, cost and time, plus totals, risks and open questions. The
 * frontend shows it in the plan panel on the right of the chat and lets the
 * user download it.
 *
 * Each Plan-mode turn refines the plan: the previous turn's plan is passed
 * back in so a follow-up ("make it cheaper", "we only have 3 months") edits
 * the plan instead of starting over.
 *
 * The LLM returns JSON; normalizePlan() below is the single place that turns
 * whatever came back into a well-formed CommunityPlan (clamps numbers, sorts
 * by priority, recomputes totals) so the UI never has to guard against a
 * half-formed object. Totals are always recomputed from the actions; the
 * model's own totals are ignored.
 */

import * as fs from "fs/promises";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { getReasoningLLM } from "../utils/model-setup";
import type { ChatTurn } from "../workflows/state";

import {
    normalizePlan,
    extractJsonObject,
    type CommunityPlan,
} from "./plan-schema";

export * from "./plan-schema";

const MAX_EVIDENCE_CHARS = 60_000;

const PLAN_JSON_SHAPE = `{
  "title": string,
  "community": string,
  "problem": string,
  "goal": string,
  "summary": string,
  "currency": "THB",
  "actions": [
    {
      "priority": number,
      "priorityLevel": "high" | "medium" | "low",
      "title": string,
      "description": string,
      "rationale": string,
      "steps": string[],
      "owner": string,
      "cost": { "min": number, "max": number, "breakdown": [{ "item": string, "amount": number }] },
      "durationWeeks": { "min": number, "max": number },
      "startWeek": number,
      "dependsOn": number[],
      "successMeasure": string
    }
  ],
  "risks": [{ "risk": string, "mitigation": string }],
  "assumptions": string[],
  "openQuestions": string[],
  "evidence": string[]
}`;

const PLANNER_SYSTEM_PROMPT = `You are a community development planner working with Thai local communities (villages, sub-districts).
You turn a community problem into a practical, costed action plan that a village committee or local government office could follow.

You get:
- the user's latest request and the conversation so far,
- the answer the assistant just gave,
- evidence retrieved from the community knowledge base (field notes, surveys, documents),
- possibly the previous version of the plan, which you must REVISE rather than replace, keeping what still fits and applying the user's latest request.

Rules:
- Ground the plan in the evidence. When the evidence names a place, a group, a resource or a number, use it. Put the key facts you relied on in "evidence" (short sentences).
- When something needed for a sound plan is missing, still produce the best plan you can, state the gap in "assumptions", and ask about it in "openQuestions" (at most 5).
- Order actions by priority: 1 is what to do first. Higher priority goes to actions that are urgent, unblock others, are cheap with high impact, or that the community already has the capacity for. Explain each placement in "rationale".
- Costs are realistic estimates in Thai baht (THB) at current local prices, as a min-max range per action, with a breakdown of the main cost items (labour, materials, training, equipment, travel...). Use 0 for actions that only need volunteer time.
- Time is in weeks: durationWeeks is a min-max range, startWeek is when the action can start counting from week 0 (respect dependsOn).
- Name a realistic owner for each action (e.g. village headman, sub-district administrative organization (SAO/อบต.), village health volunteers (อสม.), community enterprise group, school).
- 3 to 8 actions, each with 2 to 6 concrete steps.
- Write every text field in the SAME language as the user's latest request (Thai or English).

Reply with ONE JSON object and nothing else, in this shape:
${PLAN_JSON_SHAPE}`;

// ---------------------------------------------------------------------------
// The LLM step
// ---------------------------------------------------------------------------

export interface PlannerInput {
    userQuery: string;
    answer: string;
    aggregatedFilepath?: string | null;
    chatHistory?: ChatTurn[];
    previousPlan?: CommunityPlan | null;
    llmProvider: string;
    llmModel: string;
}

async function readEvidence(filepath?: string | null): Promise<string> {
    if (!filepath) return "";
    try {
        const content = await fs.readFile(filepath, "utf-8");
        // Drop agent-only comment lines, then cap the size.
        const cleaned = content.replace(/^[ \t]*<!--.*\n?/gm, "");
        return cleaned.length > MAX_EVIDENCE_CHARS
            ? cleaned.slice(0, MAX_EVIDENCE_CHARS) + "\n\n[...evidence truncated...]"
            : cleaned;
    } catch (e) {
        console.warn(`[Planner] Could not read evidence file ${filepath}: ${e}`);
        return "";
    }
}

function formatHistory(turns: ChatTurn[]): string {
    return turns
        .slice(-10)
        .map((t) => {
            const who = t.isDigest ? "Earlier conversation (summary)" : t.role === "user" ? "User" : "Assistant";
            return `${who}: ${t.content.slice(0, 2000)}`;
        })
        .join("\n\n");
}

function replyText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((c) => (typeof c === "string" ? c : c && typeof c === "object" && "text" in c && typeof c.text === "string" ? c.text : ""))
        .join("");
}

/**
 * Build the plan for this turn. Returns null (never throws) when the model
 * gives nothing usable, so a planner failure never breaks the answer.
 */
export async function generatePlan(input: PlannerInput): Promise<CommunityPlan | null> {
    const evidence = await readEvidence(input.aggregatedFilepath);
    const sections = [
        `## User's latest request\n${input.userQuery}`,
        input.chatHistory?.length ? `## Conversation so far\n${formatHistory(input.chatHistory)}` : "",
        `## Assistant's answer to the latest request\n${input.answer || "(none)"}`,
        evidence
            ? `## Evidence from the community knowledge base\n${evidence}`
            : "## Evidence from the community knowledge base\n(no evidence retrieved: rely on the conversation and state your assumptions)",
        input.previousPlan
            ? `## Previous version of the plan (revise it)\n${JSON.stringify({ ...input.previousPlan, generatedAt: undefined, version: undefined })}`
            : "",
    ].filter(Boolean);

    try {
        const llm = await getReasoningLLM(input.llmProvider, input.llmModel, 0.2);
        const response = await llm.invoke([
            new SystemMessage({ content: PLANNER_SYSTEM_PROMPT }),
            new HumanMessage({ content: sections.join("\n\n") }),
        ]);
        const text = replyText(response.content);
        const plan = normalizePlan(extractJsonObject(text), (input.previousPlan?.version ?? 0) + 1);
        if (!plan) console.warn(`[Planner] Model reply had no usable plan: ${text.slice(0, 500)}`);
        return plan;
    } catch (e) {
        console.error("[Planner] Plan generation failed:", e);
        return null;
    }
}

// ---------------------------------------------------------------------------
// Edit mode: change the current plan from a chat instruction
// ---------------------------------------------------------------------------

const PLAN_EDITOR_SYSTEM_PROMPT = `You edit an existing community action plan (Thai local communities: villages, sub-districts) on the user's instruction.

You get the current plan as JSON, the user's instruction, and the conversation so far. The user may have edited the plan by hand: treat the current plan as the truth.

Rules:
- Apply exactly what the instruction asks: change, add, remove or reorder actions, adjust costs, times, owners, steps, risks, and so on. Keep everything else as it is, word for word.
- Keep the plan consistent after the change: priorities 1..n in the order to do them, dependsOn pointing at the new priority numbers, startWeek respecting dependencies, cost ranges matching their breakdowns. Totals are recomputed for you, so leave them out.
- Costs are in Thai baht (THB); time is in weeks.
- Do not invent new evidence. If the instruction needs facts you do not have, make the change with a sensible estimate and add an assumption.
- If the instruction is unclear or cannot be applied, return the plan unchanged and say why in "reply".
- Write "reply" (one or two short sentences saying what you changed) and any new or changed text in the SAME language as the instruction (Thai or English).

Reply with ONE JSON object and nothing else, in this shape:
{
  "reply": string,
  "plan": ${PLAN_JSON_SHAPE.replace(/\n/g, "\n  ")}
}`;

export interface PlanEditInput {
    instruction: string;
    plan: CommunityPlan;
    chatHistory?: ChatTurn[];
    llmProvider: string;
    llmModel: string;
}

export interface PlanEditResult {
    plan: CommunityPlan;
    /** Short note for the chat on what changed. */
    reply: string;
}

/**
 * Edit mode: apply a chat instruction ("make step 3 cheaper", "drop the
 * training") to the current plan with one LLM call and no retrieval, so it is
 * quick and cheap. Returns null (never throws) when nothing usable came back.
 */
export async function editPlan(input: PlanEditInput): Promise<PlanEditResult | null> {
    const sections = [
        `## Current plan\n${JSON.stringify({ ...input.plan, generatedAt: undefined, version: undefined, totalCost: undefined, totalDurationWeeks: undefined })}`,
        input.chatHistory?.length ? `## Conversation so far\n${formatHistory(input.chatHistory)}` : "",
        `## The user's instruction\n${input.instruction}`,
    ].filter(Boolean);

    try {
        const llm = await getReasoningLLM(input.llmProvider, input.llmModel, 0.1);
        const response = await llm.invoke([
            new SystemMessage({ content: PLAN_EDITOR_SYSTEM_PROMPT }),
            new HumanMessage({ content: sections.join("\n\n") }),
        ]);
        const text = replyText(response.content);
        const raw = extractJsonObject(text) as { reply?: unknown; plan?: unknown } | null;
        const plan = normalizePlan(raw?.plan ?? raw, input.plan.version + 1);
        if (!plan) {
            console.warn(`[Planner] Edit reply had no usable plan: ${text.slice(0, 500)}`);
            return null;
        }
        const reply = typeof raw?.reply === "string" ? raw.reply.trim() : "";
        return { plan, reply };
    } catch (e) {
        console.error("[Planner] Plan edit failed:", e);
        return null;
    }
}
