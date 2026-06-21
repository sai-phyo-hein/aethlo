/**
 * Aggregator for multi-agent reasoning system.
 *
 * NEW MODULE — TS port of aggregator.py. Did not exist in the previous TS
 * architecture, where workers fed directly into the synthesizer with no
 * deduplication, scoring, or community grouping step at all.
 *
 * Runs after workers, before the synthesizer. Reads every markdown file the
 * workers wrote, extracts their individual JSON result blocks, deduplicates
 * identical triples/paths that multiple worker specs surfaced independently,
 * scores each unique result against the user's query, and writes ONE file —
 * grouped by community_id, exactly per spec:
 *
 * ```markdown
 * <!-- COMMUNITY_START: {community_id} -->
 * # {community_id} ({label})
 * ## relationships
 * {subject} -> ({predicate}) -> {object} | {attribute} | {causal link} | {temporal link}
 * {raw name} -> (linked) -> {canonical name}
 * ## relevant content (references for relationships)
 * {relevant chunk text}
 * <!-- COMMUNITY_END: {community_id} -->
 * ```
 *
 * Two inputs feed in from the preprocessor that the old flat-JSON format
 * (and the previous no-aggregator TS architecture) never had:
 *   - entityDetails / predicateDetails: canonical_id -> {name, raw_names}
 *     dicts, used to render the raw -> (linked) -> canonical name lines
 *   - chunkTexts: chunk_id -> {community_id, text} dicts (the preprocessor's
 *     own S3 fetch, see preprocessor.ts Step 9), used to populate "relevant
 *     content" with real source text instead of nothing
 *
 * SCORING APPROACH (semantic signal-aware):
 * Naive keyword overlap between the query and result text fails for
 * knowledge graph triples because:
 *   - The query says "issues" but the graph stores "OralHealthProblem",
 *     "EnvironmentalImpact", "IMPACT_ON" — none of which share tokens with
 *     "issues" or "problems"
 *   - Community ID tokens ("village", "1", "หมู่") match every result
 *     equally since all results share the same community_id, making the
 *     overlap score a constant that doesn't distinguish anything
 *
 * The scorer combines three signals:
 * 1. Query token overlap (stripped of community/location tokens that
 *    appear in every result and add noise)
 * 2. Semantic type signal — node types and predicate names are mapped to
 *    a relevance weight based on the query's intent category (issues/
 *    problems, people, activities, organizations, etc.)
 * 3. Predicate directionality bonus — predicates like IMPACT_ON,
 *    HAS_AFFECTING_FACTORS, CREATES_IMPACT_FROM score higher for issue
 *    queries than structural predicates like IS, HAS_EXPERTISE_IN,
 *    HOLDS_EVENTS_OF
 */

import { getManager as getMdManager } from "./tools/markdown-tools";

const RESULT_BLOCK_RE = /### Result \d+\s*\n```json\s*\n([\s\S]*?)\n```/g;
const WORD_RE = /[a-zA-Z0-9ก-๙]+/gu;

// Query intent signals -> which node types and predicates carry weight
const ISSUE_QUERY_TOKENS = new Set([
  "issue", "issues", "problem", "problems", "challenge", "challenges",
  "concern", "concerns", "difficulty", "difficulties", "obstacle", "obstacles",
  "ปัญหา", "อุปสรรค", "ความยาก",
]);

const PEOPLE_QUERY_TOKENS = new Set([
  "who", "person", "people", "leader", "leaders", "member", "members",
  "resident", "residents", "คน", "ผู้นำ", "สมาชิก",
]);

const ACTIVITY_QUERY_TOKENS = new Set([
  "activity", "activities", "event", "events", "do", "does", "doing",
  "กิจกรรม", "งาน",
]);

// Node type -> base relevance score for each intent category
const TYPE_SCORES: Record<string, Record<string, number>> = {
  impact:                   { issue: 1.0, people: 0.1, activity: 0.2 },
  directimpact:             { issue: 1.0, people: 0.1, activity: 0.2 },
  healthimpact:             { issue: 1.0, people: 0.3, activity: 0.1 },
  environmentalimpact:      { issue: 1.0, people: 0.1, activity: 0.2 },
  environmentalimpactvalue: { issue: 0.9, people: 0.1, activity: 0.1 },
  socialimpact:             { issue: 0.9, people: 0.3, activity: 0.2 },
  economicimpact:           { issue: 0.9, people: 0.1, activity: 0.1 },
  oralhealthproblem:        { issue: 1.0, people: 0.2, activity: 0.1 },
  researchtopic:            { issue: 0.7, people: 0.1, activity: 0.2 },
  person:                   { issue: 0.2, people: 1.0, activity: 0.3 },
  leader:                   { issue: 0.2, people: 1.0, activity: 0.3 },
  communityworkergroup:     { issue: 0.3, people: 0.6, activity: 0.5 },
  waterusergroup:           { issue: 0.3, people: 0.4, activity: 0.4 },
  socialcapitalactivity:    { issue: 0.2, people: 0.3, activity: 0.8 },
  waterupplyservice:        { issue: 0.3, people: 0.1, activity: 0.5 },
};

// Predicate -> base relevance score for each intent
const PREDICATE_SCORES: Record<string, Record<string, number>> = {
  IMPACT_ON:                                          { issue: 1.0, people: 0.2, activity: 0.2 },
  HAS_AFFECTING_FACTORS:                               { issue: 0.9, people: 0.1, activity: 0.2 },
  CREATES_IMPACT_FROM:                                 { issue: 0.9, people: 0.1, activity: 0.2 },
  IMPACTS_REDUCTION_OF:                                { issue: 0.8, people: 0.1, activity: 0.1 },
  HAS_PROBLEM:                                         { issue: 1.0, people: 0.1, activity: 0.1 },
  CAUSES:                                              { issue: 0.8, people: 0.1, activity: 0.1 },
  LEADS_TO:                                            { issue: 0.7, people: 0.2, activity: 0.3 },
  IS_MEMBER_OF:                                        { issue: 0.1, people: 0.9, activity: 0.3 },
  IS_LEADER_OF:                                        { issue: 0.1, people: 1.0, activity: 0.3 },
  HAS_EXPERTISE_IN:                                    { issue: 0.1, people: 0.2, activity: 0.5 },
  IS:                                                   { issue: 0.0, people: 0.1, activity: 0.1 },
  HOLDS_EVENTS_AND_ACTIVITIES_OF_SOCIAL_CAPITAL:       { issue: 0.1, people: 0.2, activity: 0.8 },
  HAS_MANAGEMENT_OF_WORK_AND_ACTIVITIES:               { issue: 0.1, people: 0.2, activity: 0.7 },
};

// Community/location tokens that appear in every result's community_id and
// add noise to overlap scoring — strip these before computing token overlap.
const NOISE_TOKENS = new Set([
  "village", "หมู่", "หมู่บ้าน", "moo", "1", "2", "3", "4", "5",
  "6", "7", "8", "9", "10", "community", "ชุมชน",
]);

// Per-community relationship cap — without this, a single community with
// 100+ matches (real observed volumes) could dominate the file even after
// the global maxResults cap, since that cap operates across all
// communities combined, not per community.
const MAX_RELATIONSHIPS_PER_COMMUNITY = 40;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChunkTextEntry {
  community_id?: string | null;
  text?: string;
  s3_key?: string;
  error?: string;
}

export interface CanonicalDetail {
  name: string;
  // English translation of the canonical name, when the registry payload
  // actually has one. Empty/absent when not available — rendered in
  // canonicalLinkLines only when non-empty, never fabricated.
  name_en?: string;
  score?: number;
  raw_names: string[];
}

export interface AggregateResult {
  filepath: string | null;
  result_count: number;
}

interface ScoredItem {
  result: Record<string, any>;
  score: number;
}

// ---------------------------------------------------------------------------
// Path unwrapping
// ---------------------------------------------------------------------------

/**
 * Return the inner {chain: [...], community_ids: [...]} dict for a path
 * result, or null if `result` isn't a path.
 *
 * markdown-tools.ts's slimResult path branch returns
 * {p: {chain: [...], community_ids: [...]}} or {path: {...}} — it
 * preserves whatever Cypher RETURN variable name was used (worker.ts's
 * find_paths query does `RETURN p`), wrapping the chain dict one level
 * deeper than every other helper in this file assumes. Every place that
 * needs to read a path's chain/community_ids must unwrap through this
 * function first — checking `"chain" in result` directly on the outer
 * object will never match, since the outer object's only key is "p"/"path".
 */
function unwrapPath(result: any): Record<string, any> | null {
  if (!result || typeof result !== "object") return null;
  for (const key of ["p", "path"]) {
    const inner = result[key];
    if (inner && typeof inner === "object" && "chain" in inner) return inner;
  }
  // Fallback: already-unwrapped shape.
  if ("chain" in result) return result;
  return null;
}

// ---------------------------------------------------------------------------
// Tokenization & intent detection
// ---------------------------------------------------------------------------

/** Lowercase word-set tokenizer including Thai Unicode block. */
function tokenize(text: string): Set<string> {
  const matches = (text || "").toLowerCase().match(WORD_RE) || [];
  return new Set(matches);
}

function setIntersectionSize(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const x of a) if (b.has(x)) count++;
  return count;
}

function setDifference(a: Set<string>, b: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const x of a) if (!b.has(x)) out.add(x);
  return out;
}

/** Detect the dominant intent category from the query token set. */
function detectIntent(queryTokens: Set<string>): "issue" | "people" | "activity" | "general" {
  const scores: Record<string, number> = {
    issue: setIntersectionSize(queryTokens, ISSUE_QUERY_TOKENS),
    people: setIntersectionSize(queryTokens, PEOPLE_QUERY_TOKENS),
    activity: setIntersectionSize(queryTokens, ACTIVITY_QUERY_TOKENS),
  };
  let best: "issue" | "people" | "activity" = "issue";
  let bestScore = -1;
  for (const k of ["issue", "people", "activity"] as const) {
    if (scores[k] > bestScore) {
      bestScore = scores[k];
      best = k;
    }
  }
  return bestScore > 0 ? best : "general";
}

/** Pull every string value out of a slimmed result object. */
function flattenText(result: any): string {
  const parts: string[] = [];
  function walk(value: any): void {
    if (typeof value === "string") {
      parts.push(value);
    } else if (Array.isArray(value)) {
      for (const v of value) walk(v);
    } else if (value && typeof value === "object") {
      for (const v of Object.values(value)) walk(v);
    }
  }
  walk(result);
  return parts.join(" ");
}

/**
 * Score a single result using token overlap + semantic type/predicate signals.
 * Returns a float in [0, 2.0] — higher is more relevant.
 */
function scoreResult(result: any, queryTokens: Set<string>, intent: string): number {
  // Strip noise tokens before overlap — community_id tokens appear in
  // every result and drown out meaningful signal.
  const cleanQuery = setDifference(queryTokens, NOISE_TOKENS);

  const flatText = flattenText(result);
  const resultTokens = setDifference(tokenize(flatText), NOISE_TOKENS);

  const tokenOverlap = cleanQuery.size
    ? setIntersectionSize(cleanQuery, resultTokens) / Math.max(cleanQuery.size, 1)
    : 0.0;

  let subjectType = "";
  let objectType = "";
  let predicate = "";

  if (result.subject && typeof result.subject === "object") {
    subjectType = (result.subject.type || "").toLowerCase();
  }
  if (result.object && typeof result.object === "object") {
    objectType = (result.object.type || "").toLowerCase();
  }
  if ("predicate" in result) {
    predicate = result.predicate || "";
  }

  // For evidence chunk results
  if ("evidence_quote" in result || "evidence_quote_en" in result) {
    const quoteTokens = setDifference(
      tokenize((result.evidence_quote_en || "") + " " + (result.evidence_quote || "")),
      NOISE_TOKENS
    );
    const quoteOverlap = cleanQuery.size
      ? setIntersectionSize(cleanQuery, quoteTokens) / Math.max(cleanQuery.size, 1)
      : 0.0;
    return Math.min(2.0, tokenOverlap + quoteOverlap);
  }

  // For path/chain results
  const pathData = unwrapPath(result);
  if (pathData !== null) {
    const chain: any[] = pathData.chain || [];
    const chainText = chain
      .map((n) => (n && typeof n === "object" ? String(n.name || "") : String(n)))
      .join(" ");
    const chainTokens = setDifference(tokenize(chainText), NOISE_TOKENS);
    const chainOverlap = cleanQuery.size
      ? setIntersectionSize(cleanQuery, chainTokens) / Math.max(cleanQuery.size, 1)
      : 0.0;
    return Math.min(2.0, tokenOverlap + chainOverlap);
  }

  // Type-based semantic score
  let typeScore = 0.0;
  if (intent !== "general") {
    const subjWeight = (TYPE_SCORES[subjectType] || {})[intent] || 0.0;
    const objWeight = (TYPE_SCORES[objectType] || {})[intent] || 0.0;
    typeScore = Math.max(subjWeight, objWeight);
  }

  // Predicate-based semantic score
  const predScore = intent !== "general" ? (PREDICATE_SCORES[predicate] || {})[intent] || 0.0 : 0.0;

  // Also check if object/subject name contains query-relevant text
  const subjName = result.subject && typeof result.subject === "object" ? result.subject.name || "" : "";
  const objName = result.object && typeof result.object === "object" ? result.object.name || "" : "";
  const nameTokens = setDifference(
    new Set([...tokenize(subjName), ...tokenize(objName)]),
    NOISE_TOKENS
  );
  const nameOverlap = cleanQuery.size
    ? setIntersectionSize(cleanQuery, nameTokens) / Math.max(cleanQuery.size, 1)
    : 0.0;

  return Math.min(2.0, tokenOverlap + typeScore + predScore + nameOverlap);
}

// ---------------------------------------------------------------------------
// Dedup key & community extraction
// ---------------------------------------------------------------------------

/** Build a dedup key for a slimmed result. */
function resultKey(result: any): string {
  if ("subject" in result && "predicate" in result && "object" in result) {
    const subjId = (result.subject || {}).canonical_id || "";
    const objId = (result.object || {}).canonical_id || "";
    return JSON.stringify(["triple", subjId, result.predicate || "", objId]);
  }

  if ("chunk_id" in result) {
    return JSON.stringify(["chunk", result.chunk_id]);
  }

  const pathData = unwrapPath(result);
  if (pathData !== null) {
    const chainIds = (pathData.chain || [])
      .filter((n: any) => n && typeof n === "object")
      .map((n: any) => n.canonical_id || "");
    return JSON.stringify(["path", chainIds]);
  }

  // Stable stringify with sorted keys, mirroring Python's
  // json.dumps(result, sort_keys=True) fallback for the "other" bucket.
  return JSON.stringify(["other", stableStringify(result)]);
}

function stableStringify(value: any): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

/**
 * Parse the ```json blocks out of one worker markdown file.
 */
async function extractResultsFromFile(filepath: string): Promise<any[]> {
  const fs = await import("fs/promises");
  let content: string;
  try {
    content = await fs.readFile(filepath, "utf-8");
  } catch {
    return [];
  }

  const results: any[] = [];
  for (const match of content.matchAll(RESULT_BLOCK_RE)) {
    try {
      results.push(JSON.parse(match[1]));
    } catch {
      continue;
    }
  }
  return results;
}

/**
 * Every community_id a result belongs to.
 *
 * Triples (from graph_hop/community_explore) carry a single community_id
 * field. Paths (from find_paths) carry a community_ids LIST inside their
 * chain dict, since a path can cross more than one community — such a
 * path is listed under every community it touches, not just the first.
 */
function resultCommunityIds(result: any): string[] {
  if (result.community_id) return [result.community_id];

  const pathData = unwrapPath(result);
  if (pathData !== null) {
    return (pathData.community_ids || []).filter((cid: any) => !!cid);
  }

  return [];
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Render one triple as: subject -> (predicate) -> object | attr | causal | temporal
 *
 * Extra relationship properties (attribute, causal link/weight, temporal
 * link — whatever markdown-tools' slimRelProperties actually found on that
 * edge) are appended after the triple, pipe-separated, in whatever order
 * their property keys appeared — there is no fixed schema for which
 * properties exist, since edges carry them inconsistently.
 *
 * Returns null for non-triple results (paths) — those are rendered
 * separately by renderPathLine.
 */
function renderRelationshipLine(result: any): string | null {
  if (!("subject" in result && "predicate" in result && "object" in result)) return null;

  const subj = result.subject || {};
  const obj = result.object || {};
  const subjName = typeof subj === "object" ? subj.name ?? "?" : String(subj);
  const objName = typeof obj === "object" ? obj.name ?? "?" : String(obj);
  const predicate = result.predicate ?? "?";

  let line = `${subjName} -> (${predicate}) -> ${objName}`;

  const properties = result.properties || {};
  const extra = Object.entries(properties)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}: ${v}`);
  if (extra.length) line += " | " + extra.join(" | ");

  return line;
}

/**
 * Render a path chain as a single relationship-style line.
 *
 * Path chains alternate node/relationship entries (see markdown-tools.ts's
 * slimPath): [node, rel, node, rel, node, ...]. Rendered as
 * subject -> (pred) -> object -> (pred) -> object ..., with any edge
 * properties pipe-separated after the whole chain rather than per-hop.
 */
function renderPathLine(result: any): string | null {
  const pathData = unwrapPath(result);
  if (pathData === null) return null;

  const chain: any[] = pathData.chain;
  if (!chain || !chain.length) return null;

  const parts: string[] = [];
  const allProperties: Record<string, any> = {};
  for (const item of chain) {
    if (item && typeof item === "object" && "predicate" in item) {
      parts.push(`-> (${item.predicate}) ->`);
      for (const [k, v] of Object.entries(item.properties || {})) {
        if (v !== null && v !== undefined) allProperties[k] = v;
      }
    } else if (item && typeof item === "object") {
      parts.push(item.name ?? "?");
    } else {
      parts.push(String(item));
    }
  }

  let line = parts.join(" ");
  const extra = Object.entries(allProperties).map(([k, v]) => `${k}: ${v}`);
  if (extra.length) line += " | " + extra.join(" | ");
  return line;
}

/**
 * Render "raw name -> (linked) -> canonical name [canonical_en]" lines
 * for one result.
 *
 * entityDetails / predicateDetails come straight from the preprocessor
 * (state.preprocessor_entity_details / state.preprocessor_predicate_details):
 * canonical_id -> {name, name_en, raw_names, score}. A result's subject/
 * object only carry canonical_id + canonical name (that's all Neo4j nodes
 * store) — this looks up the SAME canonical_id in entityDetails to
 * recover every raw surface form that resolved to it, giving the
 * synthesizer the link the preprocessor already established between what
 * was actually extracted from text and what the graph calls it.
 *
 * The "[canonical_en]" suffix is appended ONLY when the canonical record
 * actually has a name_en — most registry entries won't, since this
 * depends on whether the live Qdrant schema populates that field. There
 * is no raw-side English equivalent rendered (e.g. "raw [raw_en]") since
 * raw names come from evidence_registry's plain extracted strings, which
 * have no parallel translation field anywhere in the pipeline — only
 * curated canonical entries plausibly carry one.
 *
 * One line per (raw_name, canonical_name) pair, deduplicated across a
 * single result (a triple touches up to 3 canonical things: subject,
 * predicate, object).
 */
function canonicalLinkLines(
  result: any,
  entityDetails: Record<string, CanonicalDetail>,
  predicateDetails: Record<string, CanonicalDetail>
): string[] {
  const lines: string[] = [];
  const seenPairs = new Set<string>();

  /** "canonical name [canonical_en]" when name_en exists, else just "canonical name". */
  function formatCanonical(canonicalName: string, canonicalNameEn?: string): string {
    return canonicalNameEn ? `${canonicalName} [${canonicalNameEn}]` : canonicalName;
  }

  function addFor(canonicalId: string, details: Record<string, CanonicalDetail>): void {
    const info = details[canonicalId];
    if (!info) return;
    const canonicalName = info.name || "";
    const canonicalDisplay = formatCanonical(canonicalName, info.name_en);
    for (const rawName of info.raw_names || []) {
      if (!rawName || rawName === canonicalName) continue;
      // Dedup key uses the raw canonical name (not the display string with
      // the [en] suffix) — the suffix is cosmetic, not part of identity,
      // so two results linking the same (rawName, canonicalName) pair
      // still dedupe correctly regardless of whether name_en is present.
      const pairKey = `${rawName}\u0000${canonicalName}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        lines.push(`${rawName} -> (linked) -> ${canonicalDisplay}`);
      }
    }
  }

  const subj = result.subject;
  if (subj && typeof subj === "object" && subj.canonical_id) {
    addFor(subj.canonical_id, entityDetails);
  }

  const obj = result.object;
  if (obj && typeof obj === "object" && obj.canonical_id) {
    addFor(obj.canonical_id, entityDetails);
  }

  // Predicates are stored on triples as a canonical NAME string, not a
  // canonical_id (see markdown-tools.ts's slimRelType) — predicateDetails
  // is keyed by canonical_id, so match by name instead for this field.
  const predicateName = result.predicate;
  if (predicateName) {
    for (const info of Object.values(predicateDetails)) {
      if (info.name === predicateName) {
        const predicateDisplay = formatCanonical(predicateName, info.name_en);
        for (const rawName of info.raw_names || []) {
          if (rawName && rawName !== predicateName) {
            const pairKey = `${rawName}\u0000${predicateName}`;
            if (!seenPairs.has(pairKey)) {
              seenPairs.add(pairKey);
              lines.push(`${rawName} -> (linked) -> ${predicateDisplay}`);
            }
          }
        }
        break;
      }
    }
  }

  // Path chains: walk node entries for subject/object-style canonical links.
  const pathData = unwrapPath(result);
  if (pathData !== null) {
    for (const item of pathData.chain || []) {
      if (item && typeof item === "object" && "canonical_id" in item) {
        addFor(item.canonical_id, entityDetails);
      }
    }
  }

  return lines;
}

// ---------------------------------------------------------------------------
// splitByCommunity — used by synthesizer.ts's map-reduce path
// ---------------------------------------------------------------------------

/**
 * Split an aggregated file's content into [community_id, section_text]
 * pairs, using the COMMUNITY_START/COMMUNITY_END markers writeAggregatedFile
 * emits — not markdown heading parsing, which could collide with content
 * that happens to start with "# " (a chunk's source text, an unusual
 * community_id, etc.).
 *
 * Used by synthesizer.ts's map-reduce path (3+ communities) to summarize
 * each community's section independently before a final combine step. Each
 * returned sectionText includes everything between (not including) its own
 * START/END marker lines.
 *
 * Returns an empty array if no markers are found — callers should treat
 * that as "cannot split, fall back to single-call handling" rather than an
 * error.
 */
export function splitByCommunity(content: string): [string, string][] {
  const pattern = /<!-- COMMUNITY_START: (.*?) -->\n([\s\S]*?)<!-- COMMUNITY_END: \1 -->/g;
  const results: [string, string][] = [];
  for (const m of content.matchAll(pattern)) {
    results.push([m[1], m[2].trim()]);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Deduplicate and rank results across all worker output files, then write
 * ONE file grouped by community_id with relationships, raw->canonical
 * links, and reference chunk text per community.
 *
 * @param markdownFiles - Paths written by workers (state.markdownFiles)
 * @param userQuery - Original user question, used for relevance scoring
 * @param entityDetails - state.preprocessor_entity_details — canonical_id ->
 *   {name, raw_names, score}, used for raw->canonical link lines
 * @param predicateDetails - state.preprocessor_predicate_details — same
 *   shape as entityDetails, for predicates
 * @param chunkTexts - state.preprocessor_chunk_texts — chunk_id ->
 *   {community_id, text, s3_key, error}, the preprocessor's own S3 fetch
 *   — used to populate the "relevant content" section per community
 * @param communityLabels - state.preprocessor_community_labels —
 *   community_id -> human-readable label (e.g. village name), from
 *   metadata_registry. Rendered into each community's heading so the
 *   synthesizer never has to infer "Village 1" from an opaque internal ID
 *   string like หมู่-1_village-1.
 * @param maxResults - Hard cap on unique results passed to the synthesizer
 *
 * NOTE ON FILE LOCATION: this reads/writes through markdown-tools.ts's
 * singleton manager (getManager()), the SAME instance worker.ts's per-call
 * MarkdownToolsManager(basePath) construction is request-scoped against.
 * The caller (multi-agent-workflow.ts's aggregatorNode) MUST call
 * setMarkdownManager(state.requestId) before invoking aggregateResults,
 * exactly the same way synthesizerNode already does before reading — see
 * that node for the established pattern. Skipping this call would point
 * the aggregator at the request-naive default path and it would never
 * find the worker's actual files when requestId is set.
 */
export async function aggregateResults(
  markdownFiles: string[],
  userQuery: string,
  entityDetails: Record<string, CanonicalDetail> = {},
  predicateDetails: Record<string, CanonicalDetail> = {},
  chunkTexts: Record<string, ChunkTextEntry> = {},
  communityLabels: Record<string, string> = {},
  maxResults: number = 200
): Promise<AggregateResult> {
  const queryTokens = tokenize(userQuery);
  const intent = detectIntent(queryTokens);

  const seen: Record<string, ScoredItem> = {};

  for (const filepath of markdownFiles) {
    const results = await extractResultsFromFile(filepath);
    for (const result of results) {
      const key = resultKey(result);
      const score = scoreResult(result, queryTokens, intent);

      const existing = seen[key];
      if (!existing || score > existing.score) {
        seen[key] = { result, score };
      }
    }
  }

  const seenValues = Object.values(seen);
  if (!seenValues.length) {
    return { filepath: null, result_count: 0 };
  }

  const ranked = seenValues.sort((a, b) => b.score - a.score).slice(0, maxResults);

  // Log top-5 scores for debugging
  for (const item of ranked.slice(0, 5)) {
    const r = item.result;
    let desc: string;
    if (unwrapPath(r) !== null) {
      desc = renderPathLine(r) || "[empty path]";
    } else {
      const subj = r.subject && typeof r.subject === "object" ? r.subject.name || "?" : "?";
      const pred = r.predicate || "?";
      const obj = r.object && typeof r.object === "object" ? r.object.name || "?" : "?";
      desc = `${subj} —[${pred}]→ ${obj}`;
    }
    console.debug(`  [aggregate] score=${item.score.toFixed(3)}  ${desc}`);
  }

  const filepath = await writeAggregatedFile(
    ranked, userQuery, entityDetails, predicateDetails, chunkTexts, communityLabels
  );
  return { filepath, result_count: ranked.length };
}

/**
 * Write ranked, deduplicated results grouped by community_id.
 *
 * Results with no resolvable community_id (shouldn't normally happen,
 * since every graph_hop/find_paths/community_explore result carries one —
 * see resultCommunityIds) are grouped under "unknown" rather than silently
 * dropped, so nothing reranked is ever lost from the output. A result
 * touching multiple communities (a path crossing village boundaries) is
 * listed under every community it touches.
 */
async function writeAggregatedFile(
  ranked: ScoredItem[],
  userQuery: string,
  entityDetails: Record<string, CanonicalDetail>,
  predicateDetails: Record<string, CanonicalDetail>,
  chunkTexts: Record<string, ChunkTextEntry>,
  communityLabels: Record<string, string>
): Promise<string> {
  const md = getMdManager();

  // Group ranked results by every community_id they touch, preserving rank
  // order within each group (ranked is already score-sorted). Track each
  // community's best (lowest) rank index in the same pass so we can order
  // communities by their most relevant result without a second, quadratic
  // lookup pass.
  const byCommunity: Record<string, any[]> = {};
  const bestRank: Record<string, number> = {};
  ranked.forEach((item, idx) => {
    const result = item.result;
    const cids = resultCommunityIds(result);
    const effectiveCids = cids.length ? cids : ["unknown"];
    for (const cid of effectiveCids) {
      if (!byCommunity[cid]) byCommunity[cid] = [];
      byCommunity[cid].push(result);
      if (!(cid in bestRank)) bestRank[cid] = idx;
    }
  });

  // Community order: by the best (highest-ranked) result in each group, so
  // communities with more relevant content surface first.
  const communityOrder = Object.keys(byCommunity).sort((a, b) => bestRank[a] - bestRank[b]);

  const lines: string[] = [];
  lines.push(`# Aggregated results for: ${userQuery}\n`);

  for (const cid of communityOrder) {
    let results = byCommunity[cid];
    if (results.length > MAX_RELATIONSHIPS_PER_COMMUNITY) {
      results = results.slice(0, MAX_RELATIONSHIPS_PER_COMMUNITY);
    }

    // Explicit, unambiguous boundary markers (not just the "# {cid}"
    // heading) — let callers like synthesizer.ts split sections reliably
    // by string search rather than parsing markdown headings.
    lines.push(`<!-- COMMUNITY_START: ${cid} -->`);
    const label = communityLabels[cid];
    if (label && label !== cid) {
      // Both forms shown explicitly and unambiguously labeled, so the
      // model never has to guess which internal ID corresponds to which
      // named place the user's question used.
      lines.push(`# ${label} (internal id: ${cid})\n`);
    } else {
      lines.push(`# ${cid}\n`);
    }
    lines.push("## relationships\n");

    const canonicalLinkLinesAcc: string[] = [];
    const seenCanonicalPairs = new Set<string>();

    for (const result of results) {
      let relLine = renderRelationshipLine(result);
      if (relLine === null) relLine = renderPathLine(result);
      if (relLine) lines.push(relLine);

      for (const linkLine of canonicalLinkLines(result, entityDetails, predicateDetails)) {
        if (!seenCanonicalPairs.has(linkLine)) {
          seenCanonicalPairs.add(linkLine);
          canonicalLinkLinesAcc.push(linkLine);
        }
      }
    }

    if (canonicalLinkLinesAcc.length) {
      lines.push(""); // blank line separating triples from link lines
      lines.push(...canonicalLinkLinesAcc);
    }

    lines.push("");
    lines.push("## relevant content (references for relationships)\n");

    const communityChunks = Object.values(chunkTexts).filter(
      (info) => info.community_id === cid && info.text
    );
    if (communityChunks.length) {
      // Backstop char cap per community — the preprocessor already caps
      // chunk COUNT per community, but a handful of unusually long chunks
      // could still blow past a reasonable context budget. Add chunks in
      // order until the cap is hit; truncate only the chunk that crosses
      // the boundary, so earlier chunks are never cut mid-sentence just
      // because a later chunk happened to be long.
      const charBudget = 8000;
      let usedChars = 0;
      for (let idx = 0; idx < communityChunks.length; idx++) {
        if (usedChars >= charBudget) {
          const remainingCount = communityChunks.length - idx;
          lines.push(`*[${remainingCount} more chunk(s) omitted — community content cap reached]*`);
          break;
        }
        let text = communityChunks[idx].text || "";
        const remainingBudget = charBudget - usedChars;
        if (text.length > remainingBudget) {
          text = text.substring(0, remainingBudget) + "\n\n[truncated — community content cap reached]";
        }
        lines.push(text);
        lines.push("");
        usedChars += text.length;
      }
    } else {
      lines.push("*No reference chunk text available for this community*\n");
    }

    lines.push(`<!-- COMMUNITY_END: ${cid} -->\n`);
  }

  const content = lines.join("\n");

  // Same timestamped-filename convention writeQueryResults uses, so this
  // file doesn't collide with a previous run's aggregation and sorts
  // correctly among other files in the output directory.
  const fs = await import("fs/promises");
  const path = await import("path");
  const now = new Date();
  const timestamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("") + "_" + [
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");

  const filepath = path.join(md.getOutputDir(), `${timestamp}_aggregated_ranked.md`);
  await fs.writeFile(filepath, content, "utf-8");

  return filepath;
}