import type { CommunityPlan, PlanAction, Range } from "@/types/plan";

// Hand edits of a plan in the plan panel. The editor works on a draft where
// each action keeps its original priority as a stable id (`key`), so actions
// can be reordered, added and removed while dependsOn still points at the
// right actions. finishDraft() turns the draft back into a CommunityPlan the
// same way the backend's normalizePlan does: priorities 1..n in list order,
// dependsOn remapped (only earlier actions), totals recomputed.

export interface DraftAction extends PlanAction {
  /** Stable id while editing: the original priority, or a new number. */
  key: number;
}

export interface PlanDraft extends Omit<CommunityPlan, "actions"> {
  actions: DraftAction[];
}

export function toDraft(plan: CommunityPlan): PlanDraft {
  const clone: CommunityPlan = JSON.parse(JSON.stringify(plan));
  return { ...clone, actions: clone.actions.map((a) => ({ ...a, key: a.priority })) };
}

export function newDraftAction(draft: PlanDraft): DraftAction {
  const key = Math.max(0, ...draft.actions.map((a) => a.key)) + 1;
  const last = draft.actions[draft.actions.length - 1];
  return {
    key,
    priority: key,
    priorityLevel: "medium",
    title: "",
    description: "",
    rationale: "",
    steps: [],
    owner: "",
    cost: { min: 0, max: 0, breakdown: [] },
    durationWeeks: { min: 1, max: 1 },
    startWeek: last ? last.startWeek + last.durationWeeks.max : 0,
    dependsOn: [],
    successMeasure: "",
  };
}

const clean = (s: string) => s.trim();
const cleanList = (xs: string[]) => xs.map(clean).filter(Boolean);
const whole = (n: number) => (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);

function cleanRange(r: Range, floor = 0): Range {
  const a = Math.max(floor, whole(r.min));
  const b = Math.max(floor, whole(r.max));
  return { min: Math.min(a, b), max: Math.max(a, b) };
}

export function totalsOf(actions: PlanAction[]): Pick<CommunityPlan, "totalCost" | "totalDurationWeeks"> {
  return {
    totalCost: actions.reduce((t, a) => ({ min: t.min + a.cost.min, max: t.max + a.cost.max }), { min: 0, max: 0 }),
    totalDurationWeeks: actions.reduce(
      (t, a) => ({
        min: Math.max(t.min, a.startWeek + a.durationWeeks.min),
        max: Math.max(t.max, a.startWeek + a.durationWeeks.max),
      }),
      { min: 0, max: 0 }
    ),
  };
}

/**
 * The edited plan, or null when no action has a title (a plan needs at least
 * one). Untitled actions are dropped. The version goes up by one.
 */
export function finishDraft(draft: PlanDraft, now = new Date()): CommunityPlan | null {
  const kept = draft.actions.filter((a) => clean(a.title));
  if (!kept.length) return null;
  const newPriority = new Map(kept.map((a, i) => [a.key, i + 1]));

  const actions: PlanAction[] = kept.map((d, i) => {
    const a: PlanAction & { key?: number } = { ...d };
    delete a.key;
    const priority = i + 1;
    const breakdown = a.cost.breakdown
      .map((b) => ({ item: clean(b.item), amount: whole(b.amount) }))
      .filter((b) => b.item);
    return {
      ...a,
      priority,
      title: clean(a.title),
      description: clean(a.description),
      rationale: clean(a.rationale),
      owner: clean(a.owner),
      successMeasure: clean(a.successMeasure),
      steps: cleanList(a.steps),
      cost: { ...cleanRange(a.cost), breakdown },
      durationWeeks: cleanRange(a.durationWeeks, 1),
      startWeek: whole(a.startWeek),
      dependsOn: Array.from(
        new Set(
          a.dependsOn
            .map((d) => newPriority.get(d))
            .filter((d): d is number => typeof d === "number" && d < priority)
        )
      ),
    };
  });

  return {
    ...draft,
    title: clean(draft.title) || actions[0].title,
    community: clean(draft.community),
    problem: clean(draft.problem),
    goal: clean(draft.goal),
    summary: clean(draft.summary),
    actions,
    ...totalsOf(actions),
    risks: draft.risks.map((r) => ({ risk: clean(r.risk), mitigation: clean(r.mitigation) })).filter((r) => r.risk),
    assumptions: cleanList(draft.assumptions),
    openQuestions: cleanList(draft.openQuestions),
    evidence: cleanList(draft.evidence),
    generatedAt: now.toISOString(),
    version: draft.version + 1,
  };
}

/** "1, 3" -> [1, 3] (keys of the actions this one waits for). */
export function parseNumberList(s: string): number[] {
  return Array.from(new Set((s.match(/\d+/g) ?? []).map(Number).filter((n) => n > 0)));
}
