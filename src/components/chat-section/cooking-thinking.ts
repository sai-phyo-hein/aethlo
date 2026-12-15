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
  // Lead agent (default backend mode): the head cook plans, tastes from the
  // pantry, and sends one cook to each village.
  lead: "👩‍🍳",
  search: "🔎",
  village_workers: "🧑‍🍳",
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

// Fetch an option pool (a JSON array) from the `cooking` namespace — shared by the
// per-state message pools (cooking.messages.*) and the per-node label pools
// (cooking.labels.*). Pools are fetched raw (returnObjects) WITHOUT interpolation
// vars, so `{{n}}`/`{{ok}}`/… tokens survive intact — `pick` interpolates only the
// selected variant afterwards. Guard against a missing key (which returns the key
// path as a string) by falling back to an empty pool, which `pick` turns into "".
function pool(t: TFunction, path: string): readonly string[] {
  const found = t(`cooking.${path}`, { returnObjects: true });
  return Array.isArray(found) ? (found as readonly string[]) : [];
}

// Label for a node (e.g. "Reading the recipe"), or null for an unknown node so the
// caller can fall back to the raw step name. Emoji is looked up separately via
// NODE_EMOJI by the caller. Like the message pools, labels are a JSON array and one
// variant is picked per step (seeded off node + timestamp), so a step keeps its label
// across re-renders and the running → complete mutation. Falls back to the raw step
// name if the label pool is ever missing.
export function getCookingLabel(step: ThinkingStep, t: TFunction): string | null {
  if (!(step.step in NODE_EMOJI)) return null;
  const seed = `${step.step}|${step.timestamp.toISOString()}`;
  const found = pool(t, `labels.${step.step}`);
  return found.length ? pick(found, seed) : step.step;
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
      if (d.outcome === "fallback") return pick(pool(t, "messages.classify.fallback"), seed);
      return pick(done ? pool(t, "messages.classify.complete") : pool(t, "messages.classify.running"), seed);
    }

    case "preprocessor":
      return pick(done ? pool(t, "messages.preprocessor.complete") : pool(t, "messages.preprocessor.running"), seed);

    case "orchestrator": {
      const dishes = Array.isArray(d.strategies) ? d.strategies.length : undefined;
      if (done) {
        return typeof dishes === "number"
          ? pick(pool(t, "messages.orchestrator.completeCount"), seed, { n: dishes })
          : pick(pool(t, "messages.orchestrator.complete"), seed);
      }
      return pick(pool(t, "messages.orchestrator.running"), seed);
    }

    case "workers": {
      if (done) {
        const ok = typeof d.successful === "number" ? d.successful : undefined;
        const portions = typeof d.totalResults === "number" ? d.totalResults : undefined;
        if (typeof ok === "number" && typeof portions === "number")
          return pick(pool(t, "messages.workers.completeFull"), seed, { ok, portions });
        if (typeof ok === "number") return pick(pool(t, "messages.workers.completeOk"), seed, { ok });
        return pick(pool(t, "messages.workers.complete"), seed);
      }
      return typeof d.workerIndex === "number"
        ? pick(pool(t, "messages.workers.runningDish"), seed, { n: d.workerIndex })
        : pick(pool(t, "messages.workers.runningStart"), seed);
    }

    case "aggregator": {
      if (done) {
        if (typeof d.resultCount === "number") {
          return d.resultCount === 0
            ? pick(pool(t, "messages.aggregator.completeEmpty"), seed)
            : pick(pool(t, "messages.aggregator.completeCount"), seed, { n: d.resultCount });
        }
        return pick(pool(t, "messages.aggregator.complete"), seed);
      }
      return pick(pool(t, "messages.aggregator.running"), seed);
    }

    case "synthesizer":
      if (done) {
        return typeof d.quality === "string" && d.quality
          ? pick(pool(t, "messages.synthesizer.completeQuality"), seed, { q: d.quality })
          : pick(pool(t, "messages.synthesizer.complete"), seed);
      }
      // Several communities: one cook per village, then the plating.
      if (d.stage === "communities" && typeof d.total === "number")
        return pick(pool(t, "messages.synthesizer.communities"), seed, { done: d.done ?? 0, total: d.total });
      if (d.stage === "overview") return pick(pool(t, "messages.synthesizer.overview"), seed, { total: d.total ?? "" });
      return pick(pool(t, "messages.synthesizer.running"), seed);

    case "lead": {
      if (!done) return pick(pool(t, "messages.lead.running"), seed);
      const action = typeof d.action === "string" ? d.action : "";
      const found = pool(t, `messages.lead.${action}`);
      return found.length ? pick(found, seed) : pick(pool(t, "messages.lead.complete"), seed);
    }

    case "search":
      return done
        ? pick(pool(t, "messages.search.complete"), seed, { n: typeof d.passages === "number" ? d.passages : 0 })
        : pick(pool(t, "messages.search.running"), seed);

    case "village_workers":
      if (done) return pick(pool(t, "messages.village_workers.complete"), seed, { total: d.total ?? "" });
      return pick(pool(t, "messages.village_workers.running"), seed, { done: d.done ?? 0, total: d.total ?? "" });

    default:
      return step.message || pick(done ? pool(t, "messages.default.complete") : pool(t, "messages.default.running"), seed);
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
