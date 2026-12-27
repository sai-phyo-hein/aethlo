import { describe, it, expect, vi } from "vitest";
import { createGraphFactsLookup, type RunCypher } from "./graph-facts";

const row = (cid: string, chunk: number, subject: string, predicate: string, object: string, props = {}) => ({
    sid: subject, subject, predicate, oid: object, object, community_id: cid, chunk_id: { low: chunk, high: 0 }, props,
});

describe("graph lookup", () => {
    it("returns direct relationships in passage order, then linked ones, per village", async () => {
        const calls: Record<string, any>[] = [];
        const run: RunCypher = async (_q, params) => {
            calls.push(params);
            return params.seed_keys
                ? [row("A", 9, "drought", "CAUSES", "crop loss")]
                : [
                      row("A", 2, "fund", "LENDS_TO", "farmers"),
                      row("A", 1, "drought", "CAUSES", "debt", { causal_weight: "strong", chunk_id: 1, status: "Current" }),
                      row("B", 5, "waste", "AFFECTS", "canal"),
                  ];
        };
        const facts = await createGraphFactsLookup(run)(
            [{ community_id: "A", chunk_id: 1 }, { community_id: "A", chunk_id: "2" }, { community_id: "B", chunk_id: 5 }, { community_id: "A", chunk_id: "not-a-chunk" }],
            10
        );
        expect(calls[0].chunk_keys).toEqual(["A::1", "A::2", "B::5"]);
        expect(calls[1].seed_keys).toContain("B::waste");
        expect(facts.get("A")).toEqual(["drought → CAUSES → debt (causal_weight: strong)", "fund → LENDS_TO → farmers", "drought → CAUSES → crop loss"]);
        expect(facts.get("B")).toEqual(["waste → AFFECTS → canal"]);
    });

    it("keeps to the per-village limit and still leaves room for linked relationships", async () => {
        const run: RunCypher = async (_q, params) =>
            Array.from({ length: 20 }, (_, i) => row("A", params.seed_keys ? 9 : 1, `s${i}`, params.seed_keys ? "LINKED" : "DIRECT", `o${i}`));
        const lines = (await createGraphFactsLookup(run)([{ community_id: "A", chunk_id: 1 }], 10)).get("A")!;
        expect(lines.filter((l) => l.includes("DIRECT"))).toHaveLength(6);
        expect(lines.filter((l) => l.includes("LINKED"))).toHaveLength(4);
    });

    it("stops asking after a failed or slow query", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const failed = vi.fn(async () => [{ error: "ServiceUnavailable" }]);
        const lookup = createGraphFactsLookup(failed);
        expect((await lookup([{ community_id: "A", chunk_id: 1 }], 10)).size).toBe(0);
        await lookup([{ community_id: "A", chunk_id: 1 }], 10);
        expect(failed).toHaveBeenCalledTimes(1);

        const slow = createGraphFactsLookup(() => new Promise(() => {}), 20);
        expect((await slow([{ community_id: "A", chunk_id: 1 }], 10)).size).toBe(0);
    });
});
