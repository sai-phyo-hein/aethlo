/**
 * Lead agent: one model plans each answer itself, instead of the fixed
 * fast / full / registry routing in multi-agent-workflow.ts.
 *
 * It is told what data exists (the community registry, the source
 * passages, the knowledge graph, the previous turn's findings) and gets a
 * few tools: search passages, send one worker per village, run the graph
 * analysis, read the previous findings, ask the user to clarify. It calls
 * them in as many steps as it needs, within limits, then writes the answer.
 *
 * The knowledge graph contributes in two ways: every passage search (the
 * lead's and each worker's) also looks up the relationships around what it
 * found (graph-facts.ts, fast, no model involved, not the model's choice),
 * and graph_analysis runs the full graph pipeline when the lead asks for it.
 *
 * Limits (LEAD_LIMITS): planning steps, passage searches, worker rounds and
 * graph analyses per answer, and how many village workers run at once.
 * The limits never drop a village: every village the lead asks for gets
 * its own worker; the extra ones wait in a queue.
 *
 * When village workers ran, the answer is the lead's opening followed by
 * every worker's report word for word (as in the synthesizer's fan-out),
 * so no village is cut short by one model's output length.
 *
 * Everything the model and data stores do goes through LeadDeps, so the
 * loop is unit-tested with fakes (lead-agent.test.ts).
 */

import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { mapLimit } from "../agents/coverage";
import { formatCommunityLabel, type CommunityLocation } from "../agents/location-resolver";
import { splitByCommunity } from "../agents/aggregator";
import type { GraphFacts, GraphFactsLookup } from "./graph-facts";
import { contentText, displayName, stripLeadingHeading, withRetry } from "../agents/synthesizer";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

function envInt(name: string, fallback: number, min = 1): number {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

export function leadLimits() {
    return {
        /** Lead model calls that may use tools; one more call writes the answer. */
        steps: envInt("LEAD_MAX_STEPS", 6),
        /** search_passages calls per answer. */
        searches: envInt("LEAD_MAX_SEARCHES", 6),
        /** spawn_village_workers calls per answer (each covers any number of villages). */
        workerRounds: envInt("LEAD_MAX_WORKER_ROUNDS", 2),
        /** Village workers running at the same time; the rest wait their turn. */
        concurrency: envInt("LEAD_WORKER_CONCURRENCY", 6),
        /** graph_analysis calls per answer (each is the full graph pipeline). */
        graph: envInt("LEAD_MAX_GRAPH", 2, 0),
        /** Relationships looked up per village with each search; 0 turns the lookup off. */
        graphFacts: envInt("LEAD_GRAPH_FACTS", 25, 0),
        /** Passages each village worker reads. */
        passagesPerVillage: envInt("LEAD_PASSAGES_PER_VILLAGE", 6),
    };
}

export type LeadLimits = ReturnType<typeof leadLimits>;

/** "lead" (default) or "pipeline" (the fixed routing, also the fallback). */
export function leadAgentEnabled(): boolean {
    return (process.env.AGENT_MODE || "lead").toLowerCase() !== "pipeline";
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Passage {
    community_id: string;
    chunk_id: string | number;
    text: string;
    score: number;
}

export interface LeadModel {
    invoke(messages: BaseMessage[]): Promise<{ content: unknown; tool_calls?: { id?: string; name: string; args: Record<string, unknown> }[] }>;
}

export interface LeadDeps {
    /** The lead model, already bound to LEAD_TOOLS. */
    lead: LeadModel;
    /** The model village workers use (no tools). */
    worker: LeadModel;
    /** Passages for a query, all villages or only the given ones. */
    search(query: string, communityIds: string[] | undefined, limit: number): Promise<Passage[]>;
    /** Knowledge-graph relationships around the given passages. */
    graphFacts?: GraphFactsLookup;
    /** The full graph pipeline; aggregated content in COMMUNITY_START/END format. */
    graph?(question: string): Promise<{ content: string; filepath: string | null } | null>;
    /** The previous turn's findings file content. */
    loadPrevious?(): Promise<string | null>;
}

export type LeadEvent = { type: string; node: string; message: string; details?: Record<string, unknown> };

export interface LeadResult {
    answer: string;
    clarification: boolean;
    /** Clickable follow-ups (or, with a clarification, its options). */
    suggestions: string[];
    /** Findings in the aggregator's file format, for the evidence view, follow-ups and the planner. */
    findings: string;
    labels: Record<string, string>;
    /** Villages that got a worker, by id. */
    workedVillages: string[];
    graphFilepath: string | null;
    usage: {
        steps: number;
        searches: number;
        workerRounds: number;
        workers: number;
        /** graph_analysis runs, and how many of them returned findings. */
        graph: number;
        graphWithFindings: number;
        /** Automatic graph lookups, and the distinct relationships they found. */
        graphLookups: number;
        graphFacts: number;
    };
}

interface Village {
    key: string;
    id: string;
    label: string;
    name: string;
}

// ---------------------------------------------------------------------------
// Catalog: what the lead is told about the data
// ---------------------------------------------------------------------------

const GRAPH_LABEL_GROUPS =
    "Activity, Building, Community, Development, Event, Facility, Fund, Government, Household, Incident, Infrastructure, " +
    "InvestmentPurpose, Location, Management, Method, Metric, Objective, Occupation, Organization, Outcome, Person, Plan, " +
    "Policy, Problem, Product, Resource, Service, TemporalReference";

export function villagesFromRegistry(locations: CommunityLocation[]): Village[] {
    const sorted = [...locations].sort(
        (a, b) => (Number(a.moo) || 999) - (Number(b.moo) || 999) || a.unique_id.localeCompare(b.unique_id)
    );
    return sorted.map((loc, i) => {
        const label = formatCommunityLabel(loc);
        const labels = { [loc.unique_id]: label };
        return { key: `V${i + 1}`, id: loc.unique_id, label, name: displayName(loc.unique_id, labels) };
    });
}

function catalogTable(villages: Village[], locations: CommunityLocation[]): string {
    const byId = new Map(locations.map((l) => [l.unique_id, l]));
    const cell = (s: string | undefined) => (s || "—").replace(/\|/g, "/");
    return [
        "| Key | Village name | Moo (หมู่) | Sub-district (ตำบล) | District (อำเภอ) | Province (จังหวัด) |",
        "|---|---|---|---|---|---|",
        ...villages.map((v) => {
            const l = byId.get(v.id);
            return `| ${v.key} | ${cell(l?.village_name)} | ${cell(l?.moo)} | ${cell(l?.subdistrict)} | ${cell(l?.district)} | ${cell(l?.province)} |`;
        }),
    ].join("\n");
}

function leadSystemPrompt(params: {
    villages: Village[];
    locations: CommunityLocation[];
    limits: LeadLimits;
    hasGraph: boolean;
    hasGraphFacts: boolean;
    hasPrevious: boolean;
    mustGather: boolean;
}): string {
    const { villages, limits } = params;
    return `You are the lead analyst of a community knowledge system for villages in Thailand. You plan how to answer each question, use your tools to gather what is needed, and write the answer.

## The data

1. **Community registry** (below): the complete, authoritative list of the ${villages.length} communities in the knowledge base, with their moo (หมู่), sub-district (ตำบล), district (อำเภอ) and province (จังหวัด). Use it directly for anything about the set of communities: how many there are, their names, where they are, which ones are in a given ตำบล. Never estimate those from passages.
2. **Source passages**: survey and interview documents for each village (mostly Thai), split into passages and searchable by meaning in Thai or English. Every passage belongs to one village. Best for concrete facts: problems, needs, resources, numbers, groups, projects, quotes.
3. **Knowledge graph**${params.hasGraph || params.hasGraphFacts ? "" : " (not available for this answer)"}: entities and relationships extracted from the passages, typed into groups (${GRAPH_LABEL_GROUPS}). Best for connections: causes and effects, who does what with whom, which groups/funds/projects link to which problems, patterns that span villages.${params.hasGraphFacts ? " Every passage search and every village worker already gets the relationships around what it found (listed as \"Known relationships\"); use them to explain why things happen and what they are connected to, not only what the passages say." : ""}${params.hasGraph ? " graph_analysis goes further, following connections beyond the passages; it is slower." : ""}
${params.hasPrevious ? "4. **Previous findings**: what was gathered for the previous question in this conversation. Read it for a follow-up instead of searching again.\n" : ""}
## Community registry (${villages.length} communities; refer to them by Key in tool calls)

${catalogTable(villages, params.locations)}

## Tools

- **search_passages**: a quick look at the best passages, across all villages or only some. Use it to scout, to check a fact, or to answer a question about one or two villages.
- **spawn_village_workers**: one worker per village, each with its own search and its own report on the task you give. Use it whenever the answer needs several villages covered properly (comparisons, "which villages…", anything about a ตำบล or all villages). List EVERY village the question is about (or "ALL"); none is skipped, extra villages simply wait their turn. Their full reports are shown to the reader after your final answer; you see a shortened copy.
${params.hasGraph ? "- **graph_analysis**: runs the knowledge-graph analysis for a question and returns its findings, grouped by village. Use it when the question is ABOUT connections: why something happens, what it leads to, who works with or depends on whom, or what links several villages. When you also need village workers, call it before them or in the same round: its findings are passed to the workers.\n" : ""}${params.hasPrevious ? "- **read_previous_findings**: the findings gathered for the previous question.\n" : ""}- **suggest_follow_ups**: 2-4 follow-up questions shown to the user as buttons under your answer; one click asks it. Free (does not use up a round); call it in the same round as other tools or just before your reply.
- **ask_clarifying_question**: a LAST resort, with 2-4 clickable options. Only when the message cannot be read as any question about the communities (e.g. it refers to something you cannot see). Never for a short or broad request: answer it as described below.

## Limits for this answer

At most ${limits.steps} rounds of tool calls, ${limits.searches} passage searches, ${limits.workerRounds} rounds of village workers${params.hasGraph ? ` and ${limits.graph} graph analyses` : ""}. Plan so you stay within them: prefer one well-scoped call to many small ones. You may call several tools in one round.

## How to answer

- Never answer with only a question. A short or vague request ("summarize", "tell me about the villages", "what problems are there?") has a sensible default: answer it, then help the user narrow down.
- **Broad questions** (no specific problem, or "all villages" in general terms, without explicitly asking to cover every village one by one): give a SHORT overview that costs little and reads in about a minute: the registry facts that matter, and the main themes from ONE search across all villages, naming which villages each theme shows up in. Do NOT send workers to every village for this. Then call suggest_follow_ups with 3-4 focused questions, each about ONE specific problem in a SMALL set of 2-4 named villages where your search showed it (shape: "Compare <a problem you found> in <village> หมู่ <n>, <village> หมู่ <n> and <village> หมู่ <n>, and what could fix it").
- Every theme, number, village and follow-up you mention must come from what the tools returned or from the registry in this conversation. Never use example topics from these instructions, and never fill gaps with what villages "usually" face. If the search found little, say so and keep the overview short. End your reply with one short line saying a focused question gives a deeper answer that is quicker to read.
- **Explicit every-village requests** ("compare all villages", "each village's …", "list the problems of every หมู่"): do what was asked: village workers for every village.
- **Focused questions** (a specific problem, a few villages): go deep; it is fine to spend more here (village workers for those villages${params.hasGraph ? "; add graph_analysis when it asks about causes, effects or connections, or what could fix a problem" : ""}).
- After a deep answer, you may also suggest 2-3 natural next questions with suggest_follow_ups.
- Decide first what the question needs. Registry-only questions need no tools. A question about one village usually needs one search. A question about several villages needs village workers for all of them.
- ${params.mustGather ? "Plan mode: the answer will be turned into a community plan, so ALWAYS gather evidence (village workers or graph analysis) before answering, even for a broad question." : "Do not gather more than the question needs."}
- When you are done, reply with the answer itself (no tool call). Respond in the same language as the user's question (Thai or English), in markdown.
- **If you spawned village workers**, your reply is only the OPENING of the answer: the direct answer, then the picture across villages (patterns, differences; for a comparison or ranking one compact table with one row per village). Do not retell each village: the workers' reports follow your opening word for word under "Details by community". Do not add that heading yourself.
- Stay grounded in what the tools returned and the registry. Never invent facts or numbers; when villages report different things, say which village says what.
- Name villages by their name and moo, never by Key or internal id. Do not mention tools, agents, passages, graphs, or how the answer was made.`;
}

// ---------------------------------------------------------------------------
// Tools (OpenAI function format, for ChatOpenAI.bindTools)
// ---------------------------------------------------------------------------

export function leadTools(opts: { hasGraph: boolean; hasPrevious: boolean }) {
    const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]) => ({
        type: "function" as const,
        function: { name, description, parameters: { type: "object", properties, required } },
    });
    const tools = [
        fn(
            "search_passages",
            "Search the source passages by meaning. Returns the best passages with their village.",
            {
                query: { type: "string", description: "What to look for, in Thai or English (Thai often matches better)." },
                villages: { type: "array", items: { type: "string" }, description: "Village Keys (V1, V2, ...) to search in; omit for all villages." },
                limit: { type: "integer", description: "Passages to return (1-12, default 8)." },
            },
            ["query"]
        ),
        fn(
            "spawn_village_workers",
            "Send one worker to each listed village. Each searches that village's passages and writes a full report on the task.",
            {
                task: { type: "string", description: "What each worker must find out and report for its village (self-contained; the worker does not see the conversation)." },
                villages: { type: "array", items: { type: "string" }, description: 'Village Keys (V1, V2, ...), or ["ALL"] for every village.' },
            },
            ["task", "villages"]
        ),
        fn(
            "suggest_follow_ups",
            "Offer 2-4 follow-up questions as buttons under the answer. Each is a complete question in the user's language, specific (one problem, 2-4 named villages), as the user would type it.",
            { suggestions: { type: "array", items: { type: "string" } } },
            ["suggestions"]
        ),
        fn(
            "ask_clarifying_question",
            "Last resort: ask one short question instead of answering, with 2-4 options the user can click. Only when the message cannot be read as any question about the communities.",
            {
                question: { type: "string" },
                options: { type: "array", items: { type: "string" }, description: "2-4 short, complete replies the user can click, in the user's language." },
            },
            ["question", "options"]
        ),
    ];
    if (opts.hasGraph) {
        tools.push(
            fn(
                "graph_analysis",
                "Analyse the knowledge graph (entities and relationships) for a question. Returns findings grouped by village.",
                { question: { type: "string", description: "The question to analyse, self-contained." } },
                ["question"]
            )
        );
    }
    if (opts.hasPrevious) {
        tools.push(fn("read_previous_findings", "Read what was gathered for the previous question in this conversation.", {}, []));
    }
    return tools;
}

// ---------------------------------------------------------------------------
// Village workers
// ---------------------------------------------------------------------------

const NO_INFO = "NO_RELEVANT_INFORMATION";
const isNoInfo = (t: string) => t.replace(/[\s*_`.]/g, "").toUpperCase() === NO_INFO.replace(/_/g, "");

const VILLAGE_WORKER_SYSTEM_PROMPT = `You are one of several workers, each covering ONE village. You get a task from the lead analyst and the passages (and, when available, known relationships and knowledge-graph findings) for your village. Write your village's complete report on the task; it is shown to the reader word for word under your village's name.

- Cover every aspect the task asks about. For each: what the situation or problem is, who is affected, causes and specifics (places, groups, numbers, dates, amounts), and what is already being done, when the material says so.
- Known relationships are links (thing → relation → thing) taken from this village's documents. Use the ones that matter to the task to explain causes, effects and who is involved, in ordinary sentences; ignore the rest. If one conflicts with a passage, trust the passage.
- If the material has nothing on one aspect, say so in one line for that aspect.
- If the material has NOTHING relevant to the task at all, reply with exactly NO_RELEVANT_INFORMATION and nothing else.
- State only what your village's material says. Do not guess about other villages or about how many villages exist.
- Plain language: never mention passages, graphs, nodes, IDs, agents or "the material".
- Markdown: short paragraphs, bold labels, bullet lists. Do NOT start with a heading or the village's name. No heading bigger than ####. No introduction or conclusion for the whole answer.`;

function passagesBlock(passages: Passage[]): string {
    return passages.map((p, i) => `[${i + 1}] ${p.text.trim()}`).join("\n\n");
}

function factsBlock(facts: string[]): string {
    return facts.map((f) => `- ${f}`).join("\n");
}

async function runVillageWorker(params: {
    deps: LeadDeps;
    lookupFacts: (passages: Passage[], perVillage: number) => Promise<GraphFacts>;
    village: Village;
    task: string;
    question: string;
    language: string;
    graphSection?: string;
    limits: LeadLimits;
}): Promise<{ report: string; passages: Passage[] }> {
    const { deps, village, task } = params;
    let passages: Passage[] = [];
    try {
        passages = (await deps.search(task, [village.id], params.limits.passagesPerVillage)).filter((p) => p.community_id === village.id);
    } catch (e) {
        console.warn(`[Lead] Search failed for ${village.id}: ${e}`);
    }
    const facts = (await params.lookupFacts(passages, params.limits.graphFacts)).get(village.id) ?? [];
    const material = [
        passages.length ? `### Passages\n\n${passagesBlock(passages)}` : "",
        facts.length ? `### Known relationships\n\n${factsBlock(facts)}` : "",
        params.graphSection ? `### Knowledge-graph findings\n\n${params.graphSection.slice(0, 20000)}` : "",
    ].filter(Boolean).join("\n\n");
    if (!material) return { report: NO_INFO, passages };
    try {
        const response = await withRetry(() =>
            deps.worker.invoke([
                new SystemMessage({ content: VILLAGE_WORKER_SYSTEM_PROMPT }),
                new HumanMessage({
                    content:
                        `**User's question:** ${params.question}\n\n**Your task:** ${task}\n\n**Your village:** ${village.label}\n\n` +
                        `**Material for this village:**\n\n${material}\n\nWrite your village's report in ${params.language}.`,
                }),
            ])
        );
        const text = contentText(response.content);
        if (text) return { report: text, passages };
    } catch (e) {
        console.error(`[Lead] Worker failed for ${village.id}, using an excerpt: ${e}`);
    }
    return { report: `(Excerpt of the source material)\n${material.slice(0, 1500)}`, passages };
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

function resolveKeys(raw: unknown, villages: Village[]): { picked: Village[]; unknown: string[] } {
    const list = Array.isArray(raw) ? raw.map((x) => String(x).trim()) : typeof raw === "string" ? [raw.trim()] : [];
    if (list.some((k) => /^all$/i.test(k) || k === "*")) return { picked: [...villages], unknown: [] };
    const picked: Village[] = [];
    const unknown: string[] = [];
    for (const k of list) {
        const v = villages.find((x) => x.key.toLowerCase() === k.toLowerCase() || x.id === k);
        if (!v) unknown.push(k);
        else if (!picked.includes(v)) picked.push(v);
    }
    return { picked, unknown };
}

/** 2-4 distinct, non-empty, reasonably short options. */
export function cleanOptions(raw: unknown): string[] {
    const list = Array.isArray(raw) ? raw : [];
    const out: string[] = [];
    for (const x of list) {
        const t = String(x ?? "").trim().replace(/\s+/g, " ");
        if (t && t.length <= 300 && !out.includes(t)) out.push(t);
        if (out.length === 4) break;
    }
    return out;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "\n[...]" : s);

export async function runLeadAgent(params: {
    question: string;
    locations: CommunityLocation[];
    deps: LeadDeps;
    history?: string;
    mustGather?: boolean;
    emit?: (e: LeadEvent) => Promise<void> | void;
    stopPoint?: () => Promise<void>;
    limits?: LeadLimits;
}): Promise<LeadResult> {
    const { question, deps } = params;
    const limits = params.limits ?? leadLimits();
    const emit = async (e: LeadEvent) => {
        await params.emit?.(e);
    };
    const stopPoint = async () => {
        await params.stopPoint?.();
    };
    const villages = villagesFromRegistry(params.locations);
    const byId = new Map(villages.map((v) => [v.id, v]));
    const labels: Record<string, string> = Object.fromEntries(villages.map((v) => [v.id, v.label]));
    const thai = /[฀-๿]/.test(question);
    const language = thai ? "Thai" : "English";
    const hasGraph = !!deps.graph && limits.graph > 0;
    const hasGraphFacts = !!deps.graphFacts && limits.graphFacts > 0;
    const hasPrevious = !!deps.loadPrevious;

    const usage = { steps: 0, searches: 0, workerRounds: 0, workers: 0, graph: 0, graphWithFindings: 0, graphLookups: 0, graphFacts: 0 };
    const gathered: Gathered = {};
    const slot = (cid: string) => (gathered[cid] ||= { passages: [], reports: [], graph: [], facts: [] });
    const reports = new Map<string, string>(); // village id -> latest report
    let graphFilepath: string | null = null;
    let graphContent = "";

    const messages: BaseMessage[] = [
        new SystemMessage({
            content: leadSystemPrompt({ villages, locations: params.locations, limits, hasGraph, hasGraphFacts, hasPrevious, mustGather: !!params.mustGather }),
        }),
        new HumanMessage({
            content: `${params.history ? `**Conversation so far:**\n${params.history}\n\n` : ""}**Question:** ${question}`,
        }),
    ];

    const nameOf = (cid: string) => byId.get(cid)?.name ?? displayName(cid, labels);

    /** The relationships around these passages; kept for the findings file and the usage counts. */
    async function lookupFacts(passages: Passage[], perVillage: number): Promise<GraphFacts> {
        if (!hasGraphFacts || !passages.length) return new Map();
        usage.graphLookups++;
        const found = await deps.graphFacts!(passages, perVillage).catch((e): GraphFacts => {
            console.warn(`[Lead] Graph lookup failed: ${e}`);
            return new Map();
        });
        for (const [cid, lines] of found) {
            const known = slot(cid).facts;
            for (const line of lines) {
                if (known.includes(line)) continue;
                known.push(line);
                usage.graphFacts++;
            }
        }
        return found;
    }

    async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
        switch (name) {
            case "search_passages": {
                if (usage.searches >= limits.searches) return `Limit reached: no more passage searches for this answer (${limits.searches}).`;
                usage.searches++;
                const query = String(args.query || question);
                const limit = Math.min(12, Math.max(1, Number(args.limit) || 8));
                const { picked, unknown } = resolveKeys(args.villages, villages);
                await emit({ type: "node_start", node: "search", message: `Searching passages: ${query}`, details: { query, villages: picked.length } });
                const scope = picked.length ? picked.map((v) => v.id) : undefined;
                const found = await deps.search(query, scope, limit).catch((e) => {
                    console.warn(`[Lead] search_passages failed: ${e}`);
                    return [] as Passage[];
                });
                for (const p of found) slot(p.community_id).passages.push(p);
                // Few villages: more relationships each; many: a handful each.
                const villagesFound = new Set(found.map((p) => p.community_id)).size;
                const facts = await lookupFacts(found, Math.min(limits.graphFacts, Math.max(5, Math.floor(40 / Math.max(1, villagesFound)))));
                await emit({ type: "node_complete", node: "search", message: `Found ${found.length} passages`, details: { passages: found.length } });
                if (!found.length) return "No passages found." + (unknown.length ? ` Unknown village keys: ${unknown.join(", ")}.` : "");
                return (
                    (unknown.length ? `Unknown village keys ignored: ${unknown.join(", ")}.\n\n` : "") +
                    found.map((p, i) => `[${i + 1}] (${nameOf(p.community_id)}) ${clip(p.text.trim(), 1500)}`).join("\n\n") +
                    (facts.size
                        ? `\n\nKnown relationships (from the knowledge graph):\n\n` +
                          [...facts].map(([cid, lines]) => `(${nameOf(cid)})\n${factsBlock(lines)}`).join("\n\n")
                        : "")
                );
            }

            case "spawn_village_workers": {
                if (usage.workerRounds >= limits.workerRounds) return `Limit reached: no more worker rounds for this answer (${limits.workerRounds}).`;
                const task = String(args.task || question);
                const { picked, unknown } = resolveKeys(args.villages, villages);
                if (!picked.length) return `No known villages given${unknown.length ? ` (unknown: ${unknown.join(", ")})` : ""}. Use the Keys from the registry, or ["ALL"].`;
                usage.workerRounds++;
                usage.workers += picked.length;
                let done = 0;
                await emit({
                    type: "node_start",
                    node: "village_workers",
                    message: `One worker per village: ${picked.length} villages, ${Math.min(limits.concurrency, picked.length)} at a time`,
                    details: { done: 0, total: picked.length },
                });
                const graphSections = graphContent ? new Map(splitByCommunity(graphContent)) : new Map<string, string>();
                const results = await mapLimit(picked, limits.concurrency, async (village) => {
                    await stopPoint();
                    const r = await runVillageWorker({ deps, lookupFacts, village, task, question, language, graphSection: graphSections.get(village.id), limits });
                    done++;
                    await emit({ type: "node_progress", node: "village_workers", message: `${done}/${picked.length} villages done`, details: { done, total: picked.length } });
                    return r;
                });
                const noInfo: string[] = [];
                const shown: string[] = [];
                // What the lead reads: every report, shortened so all fit.
                const perReport = Math.max(400, Math.floor(60000 / picked.length));
                picked.forEach((village, i) => {
                    const { report, passages } = results[i];
                    for (const p of passages) slot(village.id).passages.push(p);
                    if (isNoInfo(report)) {
                        noInfo.push(village.name);
                        reports.set(village.id, NO_INFO);
                        return;
                    }
                    reports.set(village.id, report);
                    slot(village.id).reports.push(report);
                    shown.push(`### ${village.name}\n${clip(report, perReport)}`);
                });
                await emit({
                    type: "node_complete",
                    node: "village_workers",
                    message: `${picked.length} village reports ready`,
                    details: { done: picked.length, total: picked.length, noInfo: noInfo.length },
                });
                return (
                    (unknown.length ? `Unknown village keys ignored: ${unknown.join(", ")}.\n\n` : "") +
                    `Reports from ${picked.length} villages (shortened here; the full reports follow your opening):\n\n${shown.join("\n\n") || "(none had relevant information)"}` +
                    (noInfo.length ? `\n\nNo relevant information for: ${noInfo.join(", ")}.` : "")
                );
            }

            case "graph_analysis": {
                if (!deps.graph) return "The knowledge graph is not available.";
                if (usage.graph >= limits.graph) return `Limit reached: no more graph analyses for this answer (${limits.graph}).`;
                usage.graph++;
                const q = String(args.question || question);
                const out = await deps.graph(q).catch((e) => {
                    console.warn(`[Lead] graph_analysis failed: ${e}`);
                    return null;
                });
                if (!out?.content) return "The graph analysis found nothing for this question.";
                usage.graphWithFindings++;
                graphContent = graphContent ? `${graphContent}\n\n${out.content}` : out.content;
                if (out.filepath) graphFilepath = out.filepath;
                const sections = splitByCommunity(out.content);
                for (const [cid, text] of sections) slot(cid).graph.push(text);
                if (!sections.length) return clip(out.content, 40000);
                const per = Math.max(800, Math.floor(40000 / sections.length));
                return sections.map(([cid, text]) => `### ${nameOf(cid)}\n${clip(text, per)}`).join("\n\n");
            }

            case "read_previous_findings": {
                if (!deps.loadPrevious) return "There are no previous findings.";
                const prev = await deps.loadPrevious().catch(() => null);
                if (!prev) return "The previous findings could not be loaded.";
                for (const [cid, text] of splitByCommunity(prev)) slot(cid).graph.push(text);
                return clip(prev, 40000);
            }

            default:
                return `Unknown tool: ${name}`;
        }
    }

    let answer = "";
    let clarification = false;
    let suggestions: string[] = [];
    let reminded = false;

    for (let step = 0; ; step++) {
        await stopPoint();
        const finalCall = step >= limits.steps;
        if (finalCall) {
            messages.push(new HumanMessage({ content: "You have used all your tool rounds. Write the final reply now, without calling tools." }));
        }
        await emit({ type: "node_start", node: "lead", message: step === 0 ? "Planning the answer" : "Deciding the next step", details: { step: step + 1 } });
        const response = await deps.lead.invoke(messages);
        const allCalls = response.tool_calls ?? [];
        const text = contentText(response.content);
        // Follow-up suggestions are free: kept from any round, the last one too.
        const suggestCalls = allCalls.filter((c) => c.name === "suggest_follow_ups");
        for (const c of suggestCalls) suggestions = cleanOptions(c.args?.suggestions);
        const calls = finalCall ? [] : allCalls.filter((c) => c.name !== "suggest_follow_ups");

        if (!calls.length && !text && suggestCalls.length && !finalCall) {
            messages.push(new AIMessage({ content: "", tool_calls: suggestCalls.map((c, i) => ({ id: c.id || `s_${step}_${i}`, name: c.name, args: c.args ?? {} })) }));
            suggestCalls.forEach((c, i) => messages.push(new ToolMessage({ tool_call_id: c.id || `s_${step}_${i}`, content: "Saved. Now write your reply." })));
            continue;
        }

        if (!calls.length) {
            const gatheredAnything = usage.searches + usage.workerRounds + usage.graph > 0;
            if (params.mustGather && !gatheredAnything && !reminded && !finalCall) {
                reminded = true;
                messages.push(new AIMessage({ content: text }));
                messages.push(new HumanMessage({ content: "Plan mode: gather evidence (village workers or graph analysis) before answering." }));
                await emit({ type: "node_complete", node: "lead", message: "Gathering evidence first", details: { action: "gather" } });
                continue;
            }
            answer = text;
            await emit({ type: "node_complete", node: "lead", message: "Ready to answer", details: { action: "answer" } });
            break;
        }

        usage.steps++;
        const clar = calls.find((c) => c.name === "ask_clarifying_question");
        if (clar) {
            answer = String(clar.args?.question || text || "");
            clarification = !!answer;
            const options = cleanOptions(clar.args?.options);
            if (options.length) suggestions = options;
            await emit({ type: "node_complete", node: "lead", message: "Asking you to clarify", details: { action: "clarify" } });
            break;
        }

        const actions = calls.map((c) => c.name);
        await emit({
            type: "node_complete",
            node: "lead",
            message: `Next: ${actions.join(", ")}`,
            details: { action: actions.includes("spawn_village_workers") ? "workers" : actions.includes("graph_analysis") ? "graph" : actions.includes("read_previous_findings") ? "previous" : "search" },
        });
        messages.push(new AIMessage({ content: text, tool_calls: [...calls, ...suggestCalls].map((c, i) => ({ id: c.id || `call_${step}_${i}`, name: c.name, args: c.args ?? {} })) }));
        suggestCalls.forEach((c, i) => messages.push(new ToolMessage({ tool_call_id: c.id || `call_${step}_${calls.length + i}`, content: "Saved." })));
        // Graph analysis first, so workers called in the same round get its findings.
        const results: string[] = [];
        const order = [...calls.keys()].sort((a, b) => Number(calls[b].name === "graph_analysis") - Number(calls[a].name === "graph_analysis"));
        for (const i of order) {
            await stopPoint();
            results[i] = await callTool(calls[i].name, calls[i].args ?? {});
        }
        calls.forEach((c, i) => messages.push(new ToolMessage({ tool_call_id: c.id || `call_${step}_${i}`, content: results[i] })));
    }

    // Village workers ran: the lead's reply is the opening; every report
    // follows word for word, and villages with nothing are named once.
    const withReports = villages.filter((v) => reports.has(v.id));
    if (!clarification && withReports.length) {
        const parts = withReports.filter((v) => reports.get(v.id) !== NO_INFO);
        const noData = withReports.filter((v) => reports.get(v.id) === NO_INFO).map((v) => v.name);
        const out: string[] = [];
        if (answer) out.push(answer.trim(), "");
        if (parts.length) {
            out.push(`## ${thai ? "รายละเอียดแต่ละชุมชน" : "Details by community"}`, "");
            for (const v of parts) out.push(`### ${v.name}`, "", stripLeadingHeading(reports.get(v.id) || "", v.name), "");
        }
        if (noData.length) {
            out.push(thai ? `_ไม่พบข้อมูลในฐานความรู้สำหรับ: ${noData.join(", ")}_` : `_No information was found in the knowledge base for: ${noData.join(", ")}._`);
        }
        answer = out.join("\n").trim();
    }

    if (!answer) throw new Error("Lead agent produced no answer");

    return {
        answer,
        clarification,
        suggestions,
        findings: findingsFile(question, gathered, labels),
        labels,
        workedVillages: withReports.map((v) => v.id),
        graphFilepath,
        usage,
    };
}

/** What was gathered for each village, by id. */
type Gathered = Record<string, { passages: Passage[]; reports: string[]; graph: string[]; facts: string[] }>;

/** Everything gathered, in the aggregator's file format (one block per village). */
export function findingsFile(
    question: string,
    gathered: Gathered,
    labels: Record<string, string>
): string {
    const ids = Object.keys(gathered).filter((cid) => {
        const g = gathered[cid];
        return g.passages.length || g.reports.length || g.graph.length || g.facts.length;
    });
    if (!ids.length) return "";
    const lines: string[] = [`# Findings for: ${question}\n`];
    for (const cid of ids) {
        const g = gathered[cid];
        lines.push(`<!-- COMMUNITY_START: ${cid} -->`);
        const label = labels[cid];
        lines.push(label && label !== cid ? `# ${label} (internal id: ${cid})\n` : `# ${cid}\n`);
        if (g.reports.length) lines.push("## village report\n", ...g.reports.map((r) => r.trim() + "\n"));
        if (g.graph.length) lines.push("## knowledge-graph findings\n", ...g.graph.map((t) => t.trim() + "\n"));
        if (g.facts.length) lines.push("## relationships\n", factsBlock(g.facts), "");
        if (g.passages.length) {
            const seen = new Set<string>();
            lines.push("## relevant content (source passages)\n");
            for (const p of g.passages.sort((a, b) => b.score - a.score)) {
                const k = String(p.chunk_id);
                if (seen.has(k)) continue;
                seen.add(k);
                lines.push(p.text.trim(), "");
            }
        }
        lines.push(`<!-- COMMUNITY_END: ${cid} -->\n`);
    }
    return lines.join("\n");
}
