import { describe, it, expect } from "vitest";
import { cleanOptions, runLeadAgent, villagesFromRegistry, findingsFile, type LeadDeps, type LeadLimits, type Passage } from "./lead-agent";
import { splitByCommunity } from "../agents/aggregator";
import type { CommunityLocation } from "../agents/location-resolver";

const locations: CommunityLocation[] = Array.from({ length: 14 }, (_, i) => ({
    unique_id: `หมู่-${i + 1}_village${i + 1}`,
    village_name: `บ้านทดสอบ${i + 1}`,
    moo: String(i + 1),
    subdistrict: "ห้วยแก้ว",
    district: "แม่ออน",
    province: "เชียงใหม่",
}));

const limits: LeadLimits = { steps: 6, searches: 6, workerRounds: 2, concurrency: 3, graph: 2, graphFacts: 20, passagesPerVillage: 4 };

type Call = { id?: string; name: string; args: Record<string, unknown> };

/** A lead model that plays back a script, one reply per call. */
function scripted(replies: { content?: string; tool_calls?: Call[] }[]) {
    const seen: any[][] = [];
    return {
        seen,
        model: {
            async invoke(messages: any[]) {
                seen.push([...messages]);
                const r = replies[Math.min(seen.length - 1, replies.length - 1)];
                return { content: r.content ?? "", tool_calls: r.tool_calls ?? [] };
            },
        },
    };
}

function deps(lead: LeadDeps["lead"], extra: Partial<LeadDeps> = {}) {
    let running = 0;
    let peak = 0;
    const searched: (string[] | undefined)[] = [];
    const d: LeadDeps = {
        lead,
        worker: {
            async invoke(messages: any[]) {
                running++;
                peak = Math.max(peak, running);
                await new Promise((r) => setTimeout(r, 2));
                running--;
                const text = String(messages[1].content);
                const village = /\*\*Your village:\*\* (บ้านทดสอบ\d+)/.exec(text)?.[1];
                return { content: village === "บ้านทดสอบ2" ? "NO_RELEVANT_INFORMATION" : `Report for ${village}: water is short in March.` };
            },
        },
        async search(_q: string, ids: string[] | undefined, limit: number): Promise<Passage[]> {
            searched.push(ids);
            const pool = ids ?? locations.slice(0, 5).map((l) => l.unique_id);
            return pool.slice(0, limit).map((cid, i) => ({ community_id: cid, chunk_id: i, text: `passage about ${cid}`, score: 1 - i / 10 }));
        },
        ...extra,
    };
    return { d, peak: () => peak, searched };
}

describe("lead agent", () => {
    it("gives every village a worker, queued within the concurrency limit, and appends every report", async () => {
        const s = scripted([
            { tool_calls: [{ id: "a", name: "spawn_village_workers", args: { task: "Water problems", villages: ["ALL"] } }] },
            { content: "Water is short in most villages." },
        ]);
        const { d, peak } = deps(s.model);
        const r = await runLeadAgent({ question: "What water problems do villages have?", locations, deps: d, limits });

        expect(r.workedVillages).toHaveLength(14);
        expect(peak()).toBeLessThanOrEqual(3);
        expect(r.answer.startsWith("Water is short in most villages.")).toBe(true);
        expect(r.answer).toContain("## Details by community");
        for (let i = 1; i <= 14; i++) {
            if (i === 2) continue;
            expect(r.answer).toContain(`Report for บ้านทดสอบ${i}:`);
        }
        // The village with nothing is named once at the end, not given a section.
        expect(r.answer).not.toContain("Report for บ้านทดสอบ2");
        expect(r.answer).toMatch(/No information was found in the knowledge base for: บ้านทดสอบ2/);
        // The lead saw every village's report in the tool result.
        const toolMsg = s.seen[1].find((m: any) => m._getType?.() === "tool");
        expect(String(toolMsg.content)).toContain("Reports from 14 villages");
        // Findings keep one block per village for follow-ups and the evidence view.
        expect(splitByCommunity(r.findings).length).toBe(14);
    });

    it("tells the lead the registry and answers registry questions without tools", async () => {
        const s = scripted([{ content: "There are 14 villages in the knowledge base." }]);
        const { d } = deps(s.model);
        const r = await runLeadAgent({ question: "how many villages are in the kg?", locations, deps: d, limits });
        expect(r.answer).toBe("There are 14 villages in the knowledge base.");
        expect(r.usage).toEqual({ steps: 0, searches: 0, workerRounds: 0, workers: 0, graph: 0, graphWithFindings: 0, graphLookups: 0, graphFacts: 0 });
        const system = String(s.seen[0][0].content);
        expect(system).toContain("| V14 | บ้านทดสอบ14 | 14 | ห้วยแก้ว | แม่ออน | เชียงใหม่ |");
        expect(system).toContain("14 communities");
    });

    it("enforces the tool limits and forces an answer after the last step", async () => {
        const search: Call = { name: "search_passages", args: { query: "water" } };
        const s = scripted([
            { tool_calls: [search, search, search] },
            { tool_calls: [search, search, search] },
            { tool_calls: [search] },
            { content: "Final." },
        ]);
        const { d } = deps(s.model);
        const r = await runLeadAgent({ question: "water?", locations, deps: d, limits: { ...limits, steps: 3 } });
        expect(r.usage.searches).toBe(6);
        expect(r.answer).toBe("Final.");
        const last = s.seen[3];
        expect(String(last[last.length - 2].content)).toContain("Limit reached");
        expect(String(last[last.length - 1].content)).toContain("used all your tool rounds");
    });

    it("resolves village keys, scopes searches and reports unknown keys", async () => {
        const s = scripted([
            { tool_calls: [{ name: "search_passages", args: { query: "debt", villages: ["V3", "V9", "V99"] } }] },
            { content: "Answer." },
        ]);
        const { d, searched } = deps(s.model);
        await runLeadAgent({ question: "debt in หมู่ 3 and 9?", locations, deps: d, limits });
        expect(searched[0]).toEqual(["หมู่-3_village3", "หมู่-9_village9"]);
        const toolMsg = s.seen[1].find((m: any) => m._getType?.() === "tool");
        expect(String(toolMsg.content)).toContain("Unknown village keys ignored: V99");
    });

    it("returns a clarifying question as a clarification", async () => {
        const s = scripted([
            { tool_calls: [{ name: "ask_clarifying_question", args: { question: "Which village do you mean?", options: ["บ้านทดสอบ1 หมู่ 1", "บ้านทดสอบ2 หมู่ 2", "", "บ้านทดสอบ1 หมู่ 1"] } }] },
        ]);
        const { d } = deps(s.model);
        const r = await runLeadAgent({ question: "that one?", locations, deps: d, limits });
        expect(r.clarification).toBe(true);
        expect(r.answer).toBe("Which village do you mean?");
        expect(r.suggestions).toEqual(["บ้านทดสอบ1 หมู่ 1", "บ้านทดสอบ2 หมู่ 2"]);
    });

    it("in Plan mode asks the lead to gather evidence before answering", async () => {
        const s = scripted([
            { content: "Quick answer." },
            { tool_calls: [{ name: "spawn_village_workers", args: { task: "needs", villages: ["V1"] } }] },
            { content: "Opening." },
        ]);
        const { d } = deps(s.model);
        const r = await runLeadAgent({ question: "plan for หมู่ 1", locations, deps: d, limits, mustGather: true });
        expect(r.usage.workerRounds).toBe(1);
        expect(r.answer).toContain("Report for บ้านทดสอบ1");
    });

    it("passes graph findings to the village workers", async () => {
        const graphContent = `<!-- COMMUNITY_START: หมู่-1_village1 -->\nGRAPH FACT ONE\n<!-- COMMUNITY_END: หมู่-1_village1 -->`;
        const prompts: string[] = [];
        const s = scripted([
            { tool_calls: [{ name: "graph_analysis", args: { question: "causes of debt" } }] },
            { tool_calls: [{ name: "spawn_village_workers", args: { task: "debt causes", villages: ["V1"] } }] },
            { content: "Opening." },
        ]);
        const { d } = deps(s.model, {
            graph: async () => ({ content: graphContent, filepath: "/tmp/x.md" }),
            worker: {
                async invoke(m: any[]) {
                    prompts.push(String(m[1].content));
                    return { content: "Report." };
                },
            },
        });
        const r = await runLeadAgent({ question: "why debt in หมู่ 1?", locations, deps: d, limits });
        expect(prompts[0]).toContain("GRAPH FACT ONE");
        expect(r.graphFilepath).toBe("/tmp/x.md");
        expect(r.usage.graph).toBe(1);
    });
});

describe("knowledge graph in every gathered answer", () => {
    const lookup = async (passages: { community_id: string }[]) =>
        new Map([...new Set(passages.map((p) => p.community_id))].map((cid) => [cid, [`drought → CAUSES → debt in ${cid}`]]));

    it("adds relationships to a plain search without the model asking for the graph", async () => {
        const s = scripted([{ tool_calls: [{ name: "search_passages", args: { query: "debt", villages: ["V3"] } }] }, { content: "Answer." }]);
        const { d } = deps(s.model, { graphFacts: lookup });
        const r = await runLeadAgent({ question: "debt in หมู่ 3?", locations, deps: d, limits });
        const toolMsg = s.seen[1].find((m: any) => m._getType?.() === "tool");
        expect(String(toolMsg.content)).toContain("drought → CAUSES → debt in หมู่-3_village3");
        expect(r.usage).toMatchObject({ graph: 0, graphLookups: 1, graphFacts: 1 });
        expect(r.findings).toContain("## relationships\n\n- drought → CAUSES → debt in หมู่-3_village3");
    });

    it("gives each village worker its own village's relationships", async () => {
        const prompts: string[] = [];
        const s = scripted([{ tool_calls: [{ name: "spawn_village_workers", args: { task: "debt", villages: ["V1", "V3"] } }] }, { content: "Opening." }]);
        const { d } = deps(s.model, {
            graphFacts: lookup,
            worker: { async invoke(m: any[]) { prompts.push(String(m[1].content)); return { content: "Report." }; } },
        });
        const r = await runLeadAgent({ question: "debt?", locations, deps: d, limits });
        expect(prompts).toHaveLength(2);
        expect(prompts.find((p) => p.includes("บ้านทดสอบ1"))).toContain("debt in หมู่-1_village1");
        expect(prompts.find((p) => p.includes("บ้านทดสอบ1"))).not.toContain("debt in หมู่-3_village3");
        expect(r.usage).toMatchObject({ graphLookups: 2, graphFacts: 2 });
    });

    it("answers from passages when the lookup fails, and skips it when turned off", async () => {
        const script = [{ tool_calls: [{ name: "search_passages", args: { query: "debt" } }] }, { content: "Answer." }];
        let called = 0;
        const failing = async () => { called++; throw new Error("no graph"); };
        const a = await runLeadAgent({ question: "debt?", locations, deps: deps(scripted(script).model, { graphFacts: failing }).d, limits });
        expect(a.answer).toBe("Answer.");
        expect(a.usage.graphFacts).toBe(0);
        await runLeadAgent({ question: "debt?", locations, deps: deps(scripted(script).model, { graphFacts: failing }).d, limits: { ...limits, graphFacts: 0 } });
        expect(called).toBe(1);
    });

    it("runs graph_analysis before workers called in the same round, and replies in call order", async () => {
        const prompts: string[] = [];
        const s = scripted([
            { tool_calls: [
                { id: "w", name: "spawn_village_workers", args: { task: "debt causes", villages: ["V1"] } },
                { id: "g", name: "graph_analysis", args: { question: "causes of debt" } },
            ] },
            { content: "Opening." },
        ]);
        const { d } = deps(s.model, {
            graph: async () => ({ content: `<!-- COMMUNITY_START: หมู่-1_village1 -->\nGRAPH FACT ONE\n<!-- COMMUNITY_END: หมู่-1_village1 -->`, filepath: null }),
            worker: { async invoke(m: any[]) { prompts.push(String(m[1].content)); return { content: "Report." }; } },
        });
        const r = await runLeadAgent({ question: "why debt in หมู่ 1?", locations, deps: d, limits });
        expect(prompts[0]).toContain("GRAPH FACT ONE");
        expect(s.seen[1].filter((m: any) => m._getType?.() === "tool").map((m: any) => m.tool_call_id)).toEqual(["w", "g"]);
        expect(r.usage).toMatchObject({ graph: 1, graphWithFindings: 1 });
    });
});

describe("broad questions and follow-up suggestions", () => {
    it("tells the lead to answer broad requests briefly and suggest focused follow-ups, not to ask", async () => {
        const s = scripted([{ content: "Overview." }]);
        const { d } = deps(s.model);
        await runLeadAgent({ question: "summarize", locations, deps: d, limits });
        const system = String(s.seen[0][0].content);
        expect(system).toContain("Never answer with only a question");
        expect(system).toContain("Do NOT send workers to every village for this");
        expect(system).toContain("SMALL set of 2-4 named villages");
    });

    it("keeps suggestions without spending a round, including a suggestions-only reply", async () => {
        const s = scripted([
            { tool_calls: [{ name: "search_passages", args: { query: "main problems" } }, { name: "suggest_follow_ups", args: { suggestions: ["Q1", "Q2", "Q3", "Q4", "Q5"] } }] },
            { tool_calls: [{ name: "suggest_follow_ups", args: { suggestions: ["Water in หมู่ 3 and 5?", "Debt in หมู่ 1 and 2?"] } }] },
            { content: "Short overview.\n\nA focused question gives a deeper answer." },
        ]);
        const { d } = deps(s.model);
        const r = await runLeadAgent({ question: "summarize", locations, deps: d, limits });
        expect(r.answer).toContain("Short overview.");
        expect(r.suggestions).toEqual(["Water in หมู่ 3 and 5?", "Debt in หมู่ 1 and 2?"]);
        expect(r.usage.steps).toBe(1);
        expect(r.usage.workerRounds).toBe(0);
    });

    it("cleans options: trims, drops empties and duplicates, keeps at most 4", () => {
        expect(cleanOptions([" a ", "", "a", "b", "c", "d", "e"])).toEqual(["a", "b", "c", "d"]);
        expect(cleanOptions("not a list")).toEqual([]);
    });
});

describe("villagesFromRegistry / findingsFile", () => {
    it("keys villages in moo order with short names", () => {
        const v = villagesFromRegistry([...locations].reverse());
        expect(v[0].key).toBe("V1");
        expect(v[0].id).toBe("หมู่-1_village1");
        expect(v[0].name).not.toContain("_");
    });

    it("writes nothing when nothing was gathered", () => {
        expect(findingsFile("q", {}, {})).toBe("");
    });
});
