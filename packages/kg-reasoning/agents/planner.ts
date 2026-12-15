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

export type PriorityLevel = "high" | "medium" | "low";

export interface Range {
    min: number;
    max: number;
}

export interface CostItem {
    item: string;
    amount: number;
}

export interface PlanAction {
    /** 1 = do first. Unique and contiguous after normalizePlan. */
    priority: number;
    priorityLevel: PriorityLevel;
    title: string;
    description: string;
    /** Why this action sits at this priority. */
    rationale: string;
    steps: string[];
    /** Who leads it (village committee, sub-district office, ...). */
    owner: string;
    cost: Range & { breakdown: CostItem[] };
    durationWeeks: Range;
    /** Week the action starts, counted from week 0 of the plan. */
    startWeek: number;
    /** Priorities of the actions that must finish first. */
    dependsOn: number[];
    /** How to tell it worked. */
    successMeasure: string;
}

export interface CommunityPlan {
    title: string;
    community: string;
    problem: string;
    goal: string;
    summary: string;
    currency: string;
    actions: PlanAction[];
    /** Sum of the actions' cost ranges. */
    totalCost: Range;
    /** Latest (startWeek + duration) over all actions. */
    totalDurationWeeks: Range;
    risks: { risk: string; mitigation: string }[];
    assumptions: string[];
    openQuestions: string[];
    /** Short facts from the evidence the plan rests on. */
    evidence: string[];
    generatedAt: string;
    /** 1 for the first plan of a session, +1 for each refinement. */
    version: number;
}

const MAX_EVIDENCE_CHARS = 60_000;
const MAX_ACTIONS = 12;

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
{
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

// ---------------------------------------------------------------------------
// Normalization (pure; unit-tested)
// ---------------------------------------------------------------------------

function str(v: unknown, fallback = ""): string {
    return typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : fallback;
}

function num(v: unknown): number {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/[^0-9.-]/g, "")) : NaN;
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function strList(v: unknown, max = 20): string[] {
    return Array.isArray(v) ? v.map((x) => str(x)).filter(Boolean).slice(0, max) : [];
}

function range(v: unknown): Range {
    // A bare number is a point estimate.
    if (typeof v === "number" || typeof v === "string") {
        const n = Math.round(num(v));
        return { min: n, max: n };
    }
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    const a = num(o.min);
    const b = num(o.max) || a; // missing max: point estimate
    return { min: Math.round(Math.min(a, b)), max: Math.round(Math.max(a, b)) };
}

function priorityLevel(v: unknown): PriorityLevel {
    const s = str(v).toLowerCase();
    return s === "high" || s === "low" ? s : "medium";
}

/**
 * Turn the model's JSON into a well-formed CommunityPlan, or null when there
 * is no usable action in it. Actions are sorted by the model's priority and
 * renumbered 1..n; dependsOn is remapped to the new numbers and dependencies
 * on unknown or later actions are dropped. Totals are recomputed.
 */
export function normalizePlan(raw: unknown, version = 1, now = new Date()): CommunityPlan | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const rawActions = Array.isArray(r.actions) ? r.actions : [];

    const parsed = rawActions
        .filter((a): a is Record<string, unknown> => !!a && typeof a === "object")
        .map((a, i) => ({ a, oldPriority: num(a.priority) || i + 1, index: i }))
        .filter(({ a }) => str(a.title))
        .sort((x, y) => x.oldPriority - y.oldPriority || x.index - y.index)
        .slice(0, MAX_ACTIONS);

    if (parsed.length === 0) return null;

    const renumber = new Map<number, number>();
    parsed.forEach(({ oldPriority }, i) => {
        if (!renumber.has(oldPriority)) renumber.set(oldPriority, i + 1);
    });

    const actions: PlanAction[] = parsed.map(({ a }, i) => {
        const priority = i + 1;
        const costObj = (a.cost && typeof a.cost === "object" ? a.cost : {}) as Record<string, unknown>;
        const breakdown = Array.isArray(costObj.breakdown)
            ? costObj.breakdown
                  .filter((b): b is Record<string, unknown> => !!b && typeof b === "object")
                  .map((b) => ({ item: str(b.item), amount: Math.round(num(b.amount)) }))
                  .filter((b) => b.item)
                  .slice(0, 12)
            : [];
        let cost = range(a.cost);
        if (cost.max === 0 && breakdown.length) {
            const sum = breakdown.reduce((s, b) => s + b.amount, 0);
            cost = { min: sum, max: sum };
        }
        const duration = range(a.durationWeeks);
        if (duration.max === 0) {
            duration.min = 1;
            duration.max = 1;
        }
        const dependsOn = Array.isArray(a.dependsOn)
            ? Array.from(
                  new Set(
                      a.dependsOn
                          .map((d) => renumber.get(num(d)))
                          .filter((d): d is number => typeof d === "number" && d < priority)
                  )
              )
            : [];
        return {
            priority,
            priorityLevel: priorityLevel(a.priorityLevel),
            title: str(a.title),
            description: str(a.description),
            rationale: str(a.rationale),
            steps: strList(a.steps, 10),
            owner: str(a.owner),
            cost: { ...cost, breakdown },
            durationWeeks: duration,
            startWeek: Math.round(num(a.startWeek)),
            dependsOn,
            successMeasure: str(a.successMeasure),
        };
    });

    const totalCost = actions.reduce(
        (t, a) => ({ min: t.min + a.cost.min, max: t.max + a.cost.max }),
        { min: 0, max: 0 }
    );
    const totalDurationWeeks = actions.reduce(
        (t, a) => ({
            min: Math.max(t.min, a.startWeek + a.durationWeeks.min),
            max: Math.max(t.max, a.startWeek + a.durationWeeks.max),
        }),
        { min: 0, max: 0 }
    );

    const risks = Array.isArray(r.risks)
        ? r.risks
              .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
              .map((x) => ({ risk: str(x.risk), mitigation: str(x.mitigation) }))
              .filter((x) => x.risk)
              .slice(0, 10)
        : [];

    return {
        title: str(r.title) || actions[0].title,
        community: str(r.community),
        problem: str(r.problem),
        goal: str(r.goal),
        summary: str(r.summary),
        currency: str(r.currency) || "THB",
        actions,
        totalCost,
        totalDurationWeeks,
        risks,
        assumptions: strList(r.assumptions, 10),
        openQuestions: strList(r.openQuestions, 5),
        evidence: strList(r.evidence, 12),
        generatedAt: now.toISOString(),
        version,
    };
}

/** Pull the first JSON object out of a model reply (fenced or bare). */
export function extractJsonObject(raw: string): unknown | null {
    const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    let text = fence ? fence[1] : raw;
    const first = text.indexOf("{");
    const last = text.lastIndexOf("}");
    if (first < 0 || last <= first) return null;
    text = text.slice(first, last + 1);
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

/** Parse a plan persisted on a turn row (JSON string). */
export function parseStoredPlan(planJson: unknown): CommunityPlan | null {
    if (typeof planJson !== "string" || !planJson) return null;
    try {
        const p = JSON.parse(planJson) as CommunityPlan;
        return p && Array.isArray(p.actions) ? p : null;
    } catch {
        return null;
    }
}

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
        const text = typeof response.content === "string"
            ? response.content
            : Array.isArray(response.content)
              ? response.content.map((c) => (typeof c === "string" ? c : "text" in c && typeof c.text === "string" ? c.text : "")).join("")
              : "";
        const plan = normalizePlan(extractJsonObject(text), (input.previousPlan?.version ?? 0) + 1);
        if (!plan) console.warn(`[Planner] Model reply had no usable plan: ${text.slice(0, 500)}`);
        return plan;
    } catch (e) {
        console.error("[Planner] Plan generation failed:", e);
        return null;
    }
}
