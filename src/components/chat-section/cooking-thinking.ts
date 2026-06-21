import type { TFunction } from "i18next";
import type { ThinkingStep } from "./index";

// Home-cooking re-skin for the thinking block.
//
// The backend streams technical node names (preprocessor / orchestrator / workers /
// aggregator / synthesizer / classify) plus technical progress messages and raw JSON
// results. None of that is meant for end users, so we re-skin every layer the user sees
// — the node label, the progress message, and the results — into a home-cooking
// metaphor. The wording lives under the `cooking` namespace in the locale files
// (public/locales/{en,th}/translation.json); emoji are presentation only and stay here.

// classify 📖 Reading the recipe · preprocessor 🧺 Gathering ingredients ·
// orchestrator 📝 Planning the steps · workers 🍳 Cooking · aggregator 🥣 Mixing it
// together · synthesizer 🍽️ Serving it up.
export const NODE_EMOJI: Record<string, string> = {
  classify: "📖",
  preprocessor: "🧺",
  orchestrator: "📝",
  workers: "🍳",
  aggregator: "🥣",
  synthesizer: "🍽️",
};

// Friendly progress line for a step, derived from its node + status + details rather
// than the backend's technical message. Each state has a POOL of wordings; one is picked
// at random so the block doesn't repeat the exact same sentence every turn. The pick is
// SEEDED off the step's node + creation timestamp, so a given step keeps its wording
// across re-renders and in-place progress updates (steps are mutated running → complete)
// — but different steps, and the running vs complete phases (different pools), read
// differently.
//
// Per-node option pools live in the locale files. `{{n}}`, `{{ok}}`, `{{portions}}`,
// `{{q}}` are filled from the step's details at pick time (NOT by i18next — see pool()).

// Deterministic index in [0, len) from a string seed — no Math.random, so the same step
// always resolves to the same option.
function pickIndex(seed: string, len: number): number {
  if (len <= 1) return 0;
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return Math.abs(h) % len;
}

// Pick one option from a pool (seeded) and fill any `{{var}}` placeholders.
function pick(
  pool: readonly string[],
  seed: string,
  vars: Record<string, string | number> = {}
): string {
  if (pool.length === 0) return "";
  return pool[pickIndex(seed, pool.length)].replace(
    /\{\{(\w+)\}\}/g,
    (_, k: string) => (k in vars ? String(vars[k]) : "")
  );
}

// Fetch a message pool (a JSON array) from the `cooking.messages` namespace. Pools are
// fetched raw (returnObjects) WITHOUT interpolation vars, so `{{n}}`/`{{ok}}`/… tokens
// survive intact — `pick` interpolates only the selected variant afterwards. Guard
// against a missing key (which returns the key path as a string) by falling back to an
// empty pool, which `pick` turns into "".
function pool(t: TFunction, key: string): readonly string[] {
  const found = t(`cooking.messages.${key}`, { returnObjects: true });
  return Array.isArray(found) ? (found as readonly string[]) : [];
}

// Label for a node (e.g. "Reading the recipe"), or null for an unknown node so the
// caller can fall back to the raw step name. Emoji is looked up separately via
// NODE_EMOJI by the caller.
export function getCookingLabel(step: ThinkingStep, t: TFunction): string | null {
  if (!(step.step in NODE_EMOJI)) return null;
  return t(`cooking.labels.${step.step}`);
}

export function getCookingMessage(step: ThinkingStep, t: TFunction): string {
  const d = step.details || {};
  const done = step.status === "complete";
  const seed = `${step.step}|${step.timestamp.toISOString()}`;

  switch (step.step) {
    case "classify": {
      // classify is the decision step (reuse vs. fresh). When the reuse fetch fails,
      // the backend marks it complete with details.outcome = "fallback" — surface that
      // specifically; otherwise it's a neutral decision.
      if (d.outcome === "fallback") return pick(pool(t, "classify.fallback"), seed);
      return pick(done ? pool(t, "classify.complete") : pool(t, "classify.running"), seed);
    }

    case "preprocessor":
      return pick(done ? pool(t, "preprocessor.complete") : pool(t, "preprocessor.running"), seed);

    case "orchestrator": {
      const dishes = Array.isArray(d.strategies) ? d.strategies.length : undefined;
      if (done) {
        return typeof dishes === "number"
          ? pick(pool(t, "orchestrator.completeCount"), seed, { n: dishes })
          : pick(pool(t, "orchestrator.complete"), seed);
      }
      return pick(pool(t, "orchestrator.running"), seed);
    }

    case "workers": {
      if (done) {
        const ok = typeof d.successful === "number" ? d.successful : undefined;
        const portions = typeof d.totalResults === "number" ? d.totalResults : undefined;
        if (typeof ok === "number" && typeof portions === "number")
          return pick(pool(t, "workers.completeFull"), seed, { ok, portions });
        if (typeof ok === "number") return pick(pool(t, "workers.completeOk"), seed, { ok });
        return pick(pool(t, "workers.complete"), seed);
      }
      return typeof d.workerIndex === "number"
        ? pick(pool(t, "workers.runningDish"), seed, { n: d.workerIndex })
        : pick(pool(t, "workers.runningStart"), seed);
    }

    case "aggregator": {
      if (done) {
        if (typeof d.resultCount === "number") {
          return d.resultCount === 0
            ? pick(pool(t, "aggregator.completeEmpty"), seed)
            : pick(pool(t, "aggregator.completeCount"), seed, { n: d.resultCount });
        }
        return pick(pool(t, "aggregator.complete"), seed);
      }
      return pick(pool(t, "aggregator.running"), seed);
    }

    case "synthesizer":
      if (done) {
        return typeof d.quality === "string" && d.quality
          ? pick(pool(t, "synthesizer.completeQuality"), seed, { q: d.quality })
          : pick(pool(t, "synthesizer.complete"), seed);
      }
      return pick(pool(t, "synthesizer.running"), seed);

    default:
      return step.message || pick(done ? pool(t, "default.complete") : pool(t, "default.running"), seed);
  }
}

// Friendly, cooking-flavored summary of a step's results — REPLACES the raw JSON
// `details` that used to expand under each step. Returns null when there's nothing worth
// surfacing (then no expand chevron is shown). Plurals go through i18next count keys
// (cooking.units.*); the separator is cooking.summary.separator so it localizes too.
export function getCookingSummary(step: ThinkingStep, t: TFunction): string | null {
  const d = step.details || {};
  const done = step.status === "complete";
  const sep = t("cooking.summary.separator");

  switch (step.step) {
    case "preprocessor": {
      const parts: string[] = [];
      if (typeof d.entityIds === "number")
        parts.push(t("cooking.units.ingredient", { count: d.entityIds }));
      if (typeof d.predicateIds === "number")
        parts.push(t("cooking.units.link", { count: d.predicateIds }));
      return parts.length ? parts.join(sep) : null;
    }

    case "orchestrator":
      if (done && Array.isArray(d.strategies) && d.strategies.length) {
        const intro = t("cooking.summary.dishListIntro");
        const list = d.strategies
          .map((s: string) => t("cooking.summary.dishItem", { name: s }))
          .join("\n");
        return `${intro}\n${list}`;
      }
      return null;

    case "workers": {
      if (!done && typeof d.strategy === "string" && d.strategy)
        return t("cooking.summary.recipe", { name: d.strategy });
      if (done && typeof d.totalResults === "number") {
        const parts = [t("cooking.units.portion", { count: d.totalResults })];
        if (typeof d.failed === "number" && d.failed > 0)
          parts.push(t("cooking.summary.dishIssues", { count: d.failed }));
        return parts.join(sep);
      }
      return null;
    }

    case "synthesizer":
      if (done && typeof d.resultsAnalyzed === "number")
        return t("cooking.summary.portionsReviewed", { count: d.resultsAnalyzed });
      return null;

    default:
      return null;
  }
}
