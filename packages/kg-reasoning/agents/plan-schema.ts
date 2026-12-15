/**
 * The CommunityPlan shape and its normalizer, with no Node or LLM imports, so
 * both Lambdas can use it: the kg-reasoning handler (planner, plan edits) and
 * the chat-history handler (saving a plan the user edited by hand).
 */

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

const MAX_ACTIONS = 12;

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


/**
 * A plan sent by the browser (the one on screen, maybe edited by hand),
 * normalized like a model reply but keeping its version number. null when it
 * is not a usable plan.
 */
export function planFromClient(raw: unknown, now = new Date()): CommunityPlan | null {
    if (!raw || typeof raw !== "object") return null;
    const v = (raw as { version?: unknown }).version;
    const version = typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1;
    return normalizePlan(raw, version, now);
}
