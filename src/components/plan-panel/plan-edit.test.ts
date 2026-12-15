import { describe, it, expect } from "vitest";
import type { CommunityPlan } from "@/types/plan";
import { finishDraft, newDraftAction, parseNumberList, toDraft } from "./plan-edit";
import { pageCuts } from "./plan-pdf";

const action = (priority: number, title: string, extra: Partial<CommunityPlan["actions"][number]> = {}) => ({
  priority,
  priorityLevel: "medium" as const,
  title,
  description: "",
  rationale: "",
  steps: [],
  owner: "",
  cost: { min: 1000, max: 2000, breakdown: [] },
  durationWeeks: { min: 1, max: 2 },
  startWeek: 0,
  dependsOn: [],
  successMeasure: "",
  ...extra,
});

const plan: CommunityPlan = {
  title: "Water",
  community: "Ban A",
  problem: "",
  goal: "",
  summary: "",
  currency: "THB",
  actions: [action(1, "Survey"), action(2, "Tank", { dependsOn: [1], startWeek: 2 }), action(3, "Train", { dependsOn: [1, 2], startWeek: 4 })],
  totalCost: { min: 3000, max: 6000 },
  totalDurationWeeks: { min: 5, max: 6 },
  risks: [],
  assumptions: [],
  openQuestions: [],
  evidence: [],
  generatedAt: "2026-12-15T00:00:00Z",
  version: 3,
};

describe("finishDraft", () => {
  it("does not touch the original plan", () => {
    const d = toDraft(plan);
    d.actions[0].title = "Changed";
    expect(plan.actions[0].title).toBe("Survey");
  });

  it("renumbers in list order, remaps dependsOn and recomputes totals", () => {
    const d = toDraft(plan);
    // Move "Train" to the top, drop "Survey", add a new action.
    d.actions = [d.actions[2], d.actions[1]];
    d.actions[1].cost = { min: 5000, max: 9000, breakdown: [{ item: " cement ", amount: 9000.4 }, { item: "", amount: 3 }] };
    const extra = newDraftAction(d);
    extra.title = "  New  ";
    extra.dependsOn = [2]; // the tank, by key
    d.actions.push(extra);
    const out = finishDraft(d, new Date("2026-12-16T00:00:00Z"))!;
    expect(out.actions.map((a) => [a.priority, a.title, a.dependsOn])).toEqual([
      [1, "Train", []], // depended on Survey (gone) and Tank (now later)
      [2, "Tank", []],
      [3, "New", [2]],
    ]);
    expect(out.actions[1].cost.breakdown).toEqual([{ item: "cement", amount: 9000 }]);
    expect(out.totalCost).toEqual({ min: 1000 + 5000 + 0, max: 2000 + 9000 + 0 });
    expect(out.totalDurationWeeks.max).toBe(Math.max(4 + 2, 2 + 2, extra.startWeek + 1));
    expect(out.version).toBe(4);
    expect(out.generatedAt).toBe("2026-12-16T00:00:00.000Z");
  });

  it("drops untitled actions and needs at least one", () => {
    const d = toDraft(plan);
    d.actions.forEach((a) => (a.title = " "));
    expect(finishDraft(d)).toBeNull();
  });

  it("keeps ranges ordered and durations at least a week", () => {
    const d = toDraft(plan);
    d.actions[0].cost = { min: 900, max: 100, breakdown: [] };
    d.actions[0].durationWeeks = { min: 0, max: 0 };
    d.risks = [{ risk: " flood ", mitigation: "" }, { risk: "", mitigation: "x" }];
    d.openQuestions = ["a", " ", "b "];
    const out = finishDraft(d)!;
    expect(out.actions[0].cost).toMatchObject({ min: 100, max: 900 });
    expect(out.actions[0].durationWeeks).toEqual({ min: 1, max: 1 });
    expect(out.risks).toEqual([{ risk: "flood", mitigation: "" }]);
    expect(out.openQuestions).toEqual(["a", "b"]);
  });
});

describe("parseNumberList", () => {
  it("reads numbers from free text", () => {
    expect(parseNumberList("1, 3 and #3, 0")).toEqual([1, 3]);
    expect(parseNumberList("")).toEqual([]);
  });
});

describe("pageCuts", () => {
  it("fits on one page when short", () => {
    expect(pageCuts(500, [100, 200], [], 1000)).toEqual([0, 500]);
  });

  it("cuts at the lowest break that fits, never inside a kept block", () => {
    // Block 850-1100 must stay whole: the cut goes at 850, not 950.
    const cuts = pageCuts(2000, [400, 850, 950, 1100, 1800], [{ top: 850, bottom: 1100 }], 1000);
    expect(cuts).toEqual([0, 850, 1800, 2000]);
  });

  it("cuts at the page height when no break fits", () => {
    expect(pageCuts(2500, [], [], 1000)).toEqual([0, 1000, 2000, 2500]);
  });
});
