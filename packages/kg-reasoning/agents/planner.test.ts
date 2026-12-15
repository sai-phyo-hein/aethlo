import { describe, it, expect } from "vitest";
import { normalizePlan, extractJsonObject, parseStoredPlan, planFromClient } from "./planner";

const now = new Date("2026-12-15T00:00:00Z");

describe("normalizePlan", () => {
    it("returns null when there is no usable action", () => {
        expect(normalizePlan(null)).toBeNull();
        expect(normalizePlan({ title: "x", actions: [] })).toBeNull();
        expect(normalizePlan({ actions: [{ description: "no title" }] })).toBeNull();
    });

    it("sorts by priority, renumbers, remaps dependsOn and recomputes totals", () => {
        const plan = normalizePlan(
            {
                title: "Water plan",
                totalCost: { min: 1, max: 1 }, // ignored
                actions: [
                    { priority: 5, title: "Build tank", cost: { min: 50000, max: 80000 }, durationWeeks: { min: 4, max: 6 }, startWeek: 3, dependsOn: [2] },
                    { priority: 2, title: "Survey", cost: { min: 0, max: 2000 }, durationWeeks: { min: 2, max: 3 }, startWeek: 0, dependsOn: [5] },
                    { priority: 9, title: "Train volunteers", cost: "10,000", durationWeeks: 2, startWeek: 9, dependsOn: [5, 99], priorityLevel: "LOW" },
                ],
            },
            2,
            now
        )!;
        expect(plan.actions.map((a) => [a.priority, a.title])).toEqual([
            [1, "Survey"],
            [2, "Build tank"],
            [3, "Train volunteers"],
        ]);
        // Survey depended on a later action: dropped. Tank depends on survey (old 2 -> new 1).
        expect(plan.actions[0].dependsOn).toEqual([]);
        expect(plan.actions[1].dependsOn).toEqual([1]);
        expect(plan.actions[2].dependsOn).toEqual([2]);
        expect(plan.actions[2].cost).toMatchObject({ min: 10000, max: 10000 });
        expect(plan.actions[2].priorityLevel).toBe("low");
        expect(plan.actions[0].priorityLevel).toBe("medium");
        expect(plan.totalCost).toEqual({ min: 60000, max: 92000 });
        expect(plan.totalDurationWeeks).toEqual({ min: 11, max: 11 });
        expect(plan.currency).toBe("THB");
        expect(plan.version).toBe(2);
        expect(plan.generatedAt).toBe(now.toISOString());
    });

    it("falls back to the breakdown sum and a 1-week duration", () => {
        const plan = normalizePlan({
            actions: [{ title: "Meeting", cost: { breakdown: [{ item: "Snacks", amount: 500 }, { item: "Hall", amount: "1,500" }] } }],
        })!;
        expect(plan.title).toBe("Meeting");
        expect(plan.actions[0].cost).toMatchObject({ min: 2000, max: 2000 });
        expect(plan.actions[0].durationWeeks).toEqual({ min: 1, max: 1 });
    });
});

describe("extractJsonObject / parseStoredPlan", () => {
    it("reads fenced and bare JSON", () => {
        expect(extractJsonObject('Here:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
        expect(extractJsonObject('noise {"a":{"b":2}} tail')).toEqual({ a: { b: 2 } });
        expect(extractJsonObject("no json")).toBeNull();
    });

    it("parses a stored plan string", () => {
        expect(parseStoredPlan(undefined)).toBeNull();
        expect(parseStoredPlan("{bad")).toBeNull();
        expect(parseStoredPlan(JSON.stringify({ actions: [] }))).toEqual({ actions: [] });
    });
});

describe("planFromClient", () => {
    it("keeps the version of a plan sent by the browser", () => {
        const p = planFromClient({ version: 4, title: "x", actions: [{ title: "a", cost: { min: 5, max: 1 } }] }, now)!;
        expect(p.version).toBe(4);
        expect(p.actions[0].cost).toMatchObject({ min: 1, max: 5 });
        expect(p.totalCost).toEqual({ min: 1, max: 5 });
    });

    it("refuses what is not a plan", () => {
        expect(planFromClient(null)).toBeNull();
        expect(planFromClient("plan")).toBeNull();
        expect(planFromClient({ version: 2, actions: [] })).toBeNull();
    });

    it("starts at version 1 when the version is missing or bad", () => {
        expect(planFromClient({ version: -3, actions: [{ title: "a" }] })!.version).toBe(1);
    });
});
