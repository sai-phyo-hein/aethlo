// Shape of the plan that Plan mode builds. Mirrors CommunityPlan in
// packages/kg-reasoning/agents/planner.ts (frontend and Lambdas are bundled
// separately, so the type is duplicated rather than imported).

/**
 * ask: step-by-step answers. plan: full pipeline + planner (costly).
 * edit: change the current plan from a chat instruction (cheap, no retrieval).
 */
export type ChatMode = "ask" | "plan" | "edit";

export type PriorityLevel = "high" | "medium" | "low";

export interface Range {
  min: number;
  max: number;
}

export interface PlanAction {
  priority: number;
  priorityLevel: PriorityLevel;
  title: string;
  description: string;
  rationale: string;
  steps: string[];
  owner: string;
  cost: Range & { breakdown: { item: string; amount: number }[] };
  durationWeeks: Range;
  startWeek: number;
  dependsOn: number[];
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
  totalCost: Range;
  totalDurationWeeks: Range;
  risks: { risk: string; mitigation: string }[];
  assumptions: string[];
  openQuestions: string[];
  evidence: string[];
  generatedAt: string;
  version: number;
}

export function isCommunityPlan(v: unknown): v is CommunityPlan {
  return !!v && typeof v === "object" && Array.isArray((v as CommunityPlan).actions);
}
