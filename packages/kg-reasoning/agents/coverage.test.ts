import { describe, it, expect, vi, beforeEach } from "vitest";
import {
    isCoverageQuery, coverageCommunityIds, mapLimit, mergeEvidence, ensureSourceFloor,
    selectWithCommunityFloor, missingCommunities, chunk,
} from "./coverage";

describe("isCoverageQuery / coverageCommunityIds", () => {
    it("spots comparison and all-community wording in English and Thai", () => {
        expect(isCoverageQuery("Compare water problems across villages")).toBe(true);
        expect(isCoverageQuery("Which village has the most debt?")).toBe(true);
        expect(isCoverageQuery("ปัญหาของแต่ละหมู่บ้าน")).toBe(true);
        expect(isCoverageQuery("เปรียบเทียบรายได้ทุกชุมชน")).toBe(true);
        expect(isCoverageQuery("What crops do farmers grow?")).toBe(false);
        expect(isCoverageQuery("almost done")).toBe(false);
    });

    it("covers a multi-community place always, unscoped only for coverage wording", () => {
        const all = ["a", "b", "c"];
        expect(coverageCommunityIds({ query: "water in ตำบลX", resolution: "matched", resolvedIds: ["a", "b"], allIds: all })).toEqual(["a", "b"]);
        expect(coverageCommunityIds({ query: "water in บ้านA", resolution: "matched", resolvedIds: ["a"], allIds: all })).toEqual([]);
        expect(coverageCommunityIds({ query: "compare all villages", resolution: "unscoped", resolvedIds: all, allIds: all })).toEqual(all);
        expect(coverageCommunityIds({ query: "what crops grow here", resolution: "unscoped", resolvedIds: all, allIds: all })).toEqual([]);
    });

    it("covers every community when a general question's top passages already span several", () => {
        const all = ["a", "b", "c", "d", "e", "f"];
        expect(coverageCommunityIds({ query: "what problems do people face", resolution: "unscoped", resolvedIds: all, allIds: all, evidenceCommunities: 5 })).toEqual(all);
        expect(coverageCommunityIds({ query: "what problems do people face", resolution: "unscoped", resolvedIds: all, allIds: all, evidenceCommunities: 2 })).toEqual([]);
        // A named single village stays scoped, whatever the passages span.
        expect(coverageCommunityIds({ query: "water in บ้านA", resolution: "matched", resolvedIds: ["a"], allIds: all, evidenceCommunities: 5 })).toEqual([]);
    });
});

describe("mapLimit", () => {
    it("keeps order and never runs more than the limit at once", async () => {
        let running = 0, peak = 0;
        const out = await mapLimit([5, 1, 3, 2, 4], 2, async (n) => {
            running++; peak = Math.max(peak, running);
            await new Promise((r) => setTimeout(r, n));
            running--;
            return n * 10;
        });
        expect(out).toEqual([50, 10, 30, 20, 40]);
        expect(peak).toBe(2);
    });
});

describe("mergeEvidence / ensureSourceFloor", () => {
    it("dedupes by id keeping the best score", () => {
        const m = mergeEvidence([{ id: 1, score: 0.2 }, { id: 2, score: 0.5 }], [{ id: 1, score: 0.9 }]);
        expect(m.find((e) => e.id === 1)?.score).toBe(0.9);
        expect(m).toHaveLength(2);
    });

    it("re-adds the best source of a community Stage A dropped", () => {
        const sources = {
            s0: { _community_id: "a", _score: 0.9 },
            s1: { _community_id: "b", _score: 0.3 },
            s2: { _community_id: "b", _score: 0.7 },
            s3: { _community_id: "c", _score: 0.1 },
        };
        expect(ensureSourceFloor(["s0", "s3"], sources).sort()).toEqual(["s0", "s2", "s3"]);
    });
});

describe("selectWithCommunityFloor", () => {
    it("keeps low-scoring communities that a global top-N would drop", () => {
        // 30 high-scoring results in A, 5 lower ones in B; cap 20.
        const items = [
            ...Array.from({ length: 30 }, (_, i) => ({ c: "A", s: 1 - i / 100 })),
            ...Array.from({ length: 5 }, (_, i) => ({ c: "B", s: 0.5 - i / 100 })),
        ];
        const picked = selectWithCommunityFloor(items, (x) => [x.c], 20);
        expect(picked.filter((x) => x.c === "B")).toHaveLength(5);
        expect(picked).toHaveLength(20);
        // Still best-first.
        expect(picked[0]).toBe(items[0]);
    });

    it("is a plain top-N with one community", () => {
        const items = Array.from({ length: 10 }, (_, i) => ({ c: "A", s: i }));
        expect(selectWithCommunityFloor(items, (x) => [x.c], 3)).toEqual(items.slice(0, 3));
    });
});

describe("missingCommunities / chunk", () => {
    it("finds communities an answer never names, by label or id", () => {
        const labels = { c1: "บ้านแม่กำปอง หมู่ 3, ต.ห้วยแก้ว", c2: "Ban Pong", c3: "Ban Huai" };
        const answer = "In บ้านแม่กำปอง หมู่ 3 water is short; Ban Pong has enough.";
        expect(missingCommunities(answer, ["c1", "c2", "c3"], labels)).toEqual(["c3"]);
    });

    it("splits into groups", () => {
        expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    });
});

// ---- Synthesizer map-reduce with coverage (LLM mocked) ----

const invoke = vi.fn();
vi.mock("../utils/model-setup", () => ({
    getReasoningLLM: vi.fn(async () => ({ invoke })),
}));

function aggregatedFile(ids: string[]): string {
    return ids.map((id) => `<!-- COMMUNITY_START: ${id} -->\n# ${id}\n## relationships\nfact about ${id}\n<!-- COMMUNITY_END: ${id} -->\n`).join("\n");
}

describe("SynthesizerAgent coverage", () => {
    beforeEach(() => {
        invoke.mockReset();
    });

    it("never drops a community whose agent fails, and names the ones with no data", async () => {
        const fs = await import("fs/promises");
        const os = await import("os");
        const path = await import("path");
        const file = path.join(os.tmpdir(), `cov-${Date.now()}.md`);
        await fs.writeFile(file, aggregatedFile(["v1", "v2", "v3"]));

        const seen: string[] = [];
        invoke.mockImplementation(async (messages: { content: string }[]) => {
            const sys = String(messages[0].content);
            const user = String(messages[1].content);
            seen.push(sys.slice(0, 40));
            if (sys.startsWith("You are one of several agents")) {
                if (user.includes("fact about v2")) throw new Error("rate limited");
                return { content: user.includes("v1") ? "v1 part." : "v3 part." };
            }
            // The opening sees every part and the community with no data.
            expect(user).toContain("Village Four");
            return { content: "Opening." };
        });

        const { SynthesizerAgent } = await import("./synthesizer");
        const agent = new SynthesizerAgent("openrouter", "m", 0.3);
        const res = await agent.synthesizeAnswer("Compare all villages", file, [], {
            communityIds: ["v1", "v2", "v3", "v4"],
            labels: { v1: "Village One", v2: "Village Two", v3: "Village Three", v4: "Village Four" },
        });
        expect(res.answer).toContain("### Village Two");
        expect(res.answer).toContain("Village Four");
        // v2's part was tried twice (retry), then passed on as an excerpt.
        expect(seen.filter((s) => s.startsWith("You are one of several agents")).length).toBe(4);
    }, 15000);
});
