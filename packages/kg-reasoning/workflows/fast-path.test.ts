/**
 * Routing tests for runMultiAgentWorkflow: a question the router marks
 * "fast" must go preprocessor(fast) -> synthesizer with no orchestrator,
 * no Stage A/B LLM calls and no canonical lookups; "full" must keep the
 * old path. All backends are mocked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const llmCalls: string[] = [];
let routerReply = "";

vi.mock("../utils/model-setup", () => ({
    getReasoningLLM: vi.fn().mockImplementation(async () => ({
        invoke: vi.fn().mockImplementation(async (messages: any[]) => {
            const system = String(messages[0]?.content || "");
            if (system.includes("You have three jobs")) {
                llmCalls.push("router");
                return { content: routerReply };
            }
            if (system.includes("Knowledge Answer Synthesizer")) {
                llmCalls.push("synthesizer");
                return { content: "answer from passages" };
            }
            if (system.includes("evidence triage")) {
                llmCalls.push("stageA");
                return { content: '{"relevant_passage_numbers":[0,1]}' };
            }
            if (system.includes("query analyst")) {
                llmCalls.push("stageB");
                return { content: '{"sources":{}}' };
            }
            if (system.includes("community relevance filter")) {
                llmCalls.push("community");
                return { content: '{"relevant_unique_ids":[]}' };
            }
            llmCalls.push("other");
            return { content: "{}" };
        }),
    })),
    getEmbeddingClient: vi.fn(),
    fetchSecret: vi.fn(),
}));

const searchEvidence = vi.fn();
const lookups = vi.fn().mockResolvedValue([]);
vi.mock("../agents/tools/qdrant-tools", () => ({
    getManager: () => ({
        getAllCommunityMetadata: vi.fn().mockResolvedValue([
            { unique_id: "c1", village_name: "บ้านหนองบัว", location_moo: "1", subdistrict: "ท่าทราย", district: "เมือง", province: "ตัวอย่าง" },
            { unique_id: "c2", village_name: "บ้านดอนแก้ว", location_moo: "2", subdistrict: "ท่าทราย", district: "เมือง", province: "ตัวอย่าง" },
        ]),
        searchEvidence,
        getCanonicalEntities: lookups,
        getCanonicalPredicates: lookups,
        getEntitiesByCanonicalIds: lookups,
        getPredicatesByCanonicalIds: lookups,
    }),
}));

vi.mock("../agents/tools/chunk-tools", () => ({
    fetchS3Chunks: vi.fn().mockImplementation(async (refs: any[]) =>
        refs.map((r) => ({ ...r, text: `full chunk ${r.chunk_id} of ${r.community_id}`, s3_key: "k" }))
    ),
}));

vi.mock("../agents/tools/aggregator-store", () => ({
    uploadAggregatedFile: vi.fn().mockResolvedValue("s3/key.md"),
    fetchAggregatedFile: vi.fn().mockResolvedValue(null),
}));

const orchestratorCalls = vi.fn();
vi.mock("../agents/orchestrator", () => ({
    OrchestratorAgent: vi.fn().mockImplementation(() => ({
        initialize: vi.fn(),
        analyzeAndPlanWithContext: orchestratorCalls.mockResolvedValue({ strategies: [], workerSpecs: [] }),
        analyzeAndPlan: orchestratorCalls.mockResolvedValue({ strategies: [], workerSpecs: [] }),
    })),
}));

import { runMultiAgentWorkflow } from "./multi-agent-workflow";

function evidencePoint(id: string, community: string, chunk: number) {
    return {
        id, query: "q", score: 0.9, raw_score: 0.9, is_rrf: false, chunk_id: String(chunk),
        entities: ["e"], predicates: ["p"], evidence_quote: `quote ${id}`, evidence_quote_en: "",
        community_id: community,
    };
}

describe("fast path routing", () => {
    beforeEach(() => {
        llmCalls.length = 0;
        searchEvidence.mockReset();
        orchestratorCalls.mockClear();
        searchEvidence.mockResolvedValue([evidencePoint("a", "c2", 1), evidencePoint("b", "c2", 2)]);
    });

    it("simple village question: router + synthesizer only, search filtered to the village", async () => {
        routerReply = '{"expanded_query":"บ้านดอนแก้ว ปัญหา","route":"fast","places":["บ้านดอนแก้ว"]}';
        const state = await runMultiAgentWorkflow({ userQuery: "Ban Don Kaew has what problems?", requestId: "t1", chatSessionId: "s1", chatTime: "2026-12-14T00:00:00Z" });

        expect(state.status).not.toBe("error");
        expect(state.retrievalRoute).toBe("fast");
        expect(state.finalAnswer).toBe("answer from passages");
        expect(llmCalls).toEqual(["router", "synthesizer"]);
        expect(orchestratorCalls).not.toHaveBeenCalled();
        expect(lookups).not.toHaveBeenCalled();
        // community filter pushed into Qdrant: 4th arg
        expect(searchEvidence.mock.calls[0][3]).toEqual(["c2"]);
        expect(state.preprocessor_community_resolution).toBe("location_match");
        expect(state.aggregatedS3Path).toBe("s3/key.md");
    });

    it("no place named: no community LLM call, unfiltered search", async () => {
        routerReply = '{"expanded_query":"health problems","route":"fast","places":[]}';
        await runMultiAgentWorkflow({ userQuery: "What health problems are there?", requestId: "t2" });
        expect(llmCalls).not.toContain("community");
        expect(searchEvidence.mock.calls[0][3]).toBeUndefined();
    });

    it("complex question keeps the full pipeline", async () => {
        routerReply = '{"expanded_query":"compare","route":"full","places":[]}';
        const state = await runMultiAgentWorkflow({ userQuery: "Compare village 1 and village 2", requestId: "t3" });
        expect(state.retrievalRoute).toBe("full");
        expect(llmCalls).toContain("stageA");
        expect(orchestratorCalls).toHaveBeenCalled();
    });

    it("FAST_PATH=off forces the full pipeline", async () => {
        process.env.FAST_PATH = "off";
        routerReply = '{"expanded_query":"x","route":"fast","places":[]}';
        const state = await runMultiAgentWorkflow({ userQuery: "What is X?", requestId: "t4" });
        delete process.env.FAST_PATH;
        expect(state.retrievalRoute).toBe("full");
        expect(orchestratorCalls).toHaveBeenCalled();
    });

    it("fast route with no evidence falls back to the orchestrator", async () => {
        searchEvidence.mockResolvedValue([]);
        routerReply = '{"expanded_query":"x","route":"fast","places":[]}';
        const state = await runMultiAgentWorkflow({ userQuery: "What is X?", requestId: "t5" });
        expect(state.retrievalRoute).toBe("full");
        expect(orchestratorCalls).toHaveBeenCalled();
    });
});
