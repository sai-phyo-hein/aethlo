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
 * Three inputs feed in from the preprocessor that the old flat-JSON format
 * (and the previous no-aggregator TS architecture) never had:
 *   - entityDetails / predicateDetails: canonical_id -> {name, raw_names}
 *     dicts, used to render the raw -> (linked) -> canonical name lines
 *   - chunkTexts: chunk_id -> {community_id, text} dicts (the preprocessor's
 *     own S3 fetch, see preprocessor.ts Step 9), used to populate "relevant
 *     content" with real source text instead of nothing
 *   - chunkDetails: chunk_id -> {score, community_id, quote} dicts — "score"
 *     is a normalized [0,1] relevance value between the user's query and
 *     that chunk, already computed by the preprocessor's evidence search
 *     (qdrant-tools.ts's searchEvidence normalizes it at the source
 *     regardless of whether the underlying retrieval was dense-only cosine
 *     similarity or hybrid dense+sparse RRF fusion). This is the primary
 *     signal scoreResult uses now.
 *
 * SCORING APPROACH (v3 — embedding-aware, no hardcoded categories):
 * An earlier version mapped node types and predicates to hand-picked
 * relevance weights per query "intent" (issue/people/activity), guessed in
 * advance. That breaks for any query, type, or predicate whose wording
 * wasn't anticipated — a query about "irrigation" when the hardcoded table
 * only knows "issue"/"people"/"activity", or a new node type added to the
 * graph after the table was written. Relevance for unseen vocabulary was
 * exactly zero until someone edited the table.
 *
 * This version replaces all of that with two query-aware signals, neither
 * of which requires anticipating vocabulary in advance:
 * 1. EMBEDDING SIMILARITY (primary). Every triple is evidenced by a
 *    specific chunk_id (markdown-tools.ts's slimResult pulls it off the
 *    originating Neo4j edge's properties), and every path hop now carries
 *    its own chunk_id the same way (markdown-tools.ts's slimPath surfaces
 *    it instead of stripping it). Looking that score up per result means
 *    the retrieval layer, not a hand-written table, decides how relevant a
 *    result's underlying evidence is, for triples and multi-hop paths
 *    alike.
 * 2. LEXICAL OVERLAP (secondary). Plain token overlap between the query
 *    and the result's own subject/predicate/object names (or, for paths,
 *    its chain's node names), stripped of community/location noise
 *    tokens — catches exact-term matches a chunk-level embedding score
 *    can blur.
 *
 * chunkDetails must be passed in (state.preprocessor_chunk_details) for
 * signal 1 to be available; without it, scoring degrades to lexical
 * overlap only.
 */

import { getManager as getMdManager } from "./tools/markdown-tools";
import { selectWithCommunityFloor } from "./coverage";

const RESULT_BLOCK_RE = /### Result \d+\s*\n```json\s*\n([\s\S]*?)\n```/g;
// Matches the <!-- CHUNK_START: {id} community: {cid} --> ... <!-- CHUNK_END: {id} -->
// sections written by worker.ts's writeQueryResults when it fetches chunk texts from S3.
const CHUNK_TEXT_RE = /<!-- CHUNK_START: (\S+) community: (\S*) -->\n([\s\S]*?)\n<!-- CHUNK_END: \1 -->/g;
const WORD_RE = /[a-zA-Z0-9ก-๙]+/gu;

// Community/location tokens that appear in every result's community_id and
// add noise to lexical overlap scoring — strip these before computing
// overlap. This is NOT a relevance judgment about query meaning, just a
// structural fact about this pipeline's data: every triple in a community
// carries that community's id/number tokens regardless of content.
const NOISE_TOKENS = new Set([
  "village", "หมู่", "หมู่บ้าน", "moo", "1", "2", "3", "4", "5",
  "6", "7", "8", "9", "10", "community", "ชุมชน",
]);

// Per-community relationship window — total rendered lines across all
// subjects in one community section. The stratifyResults function selects
// the top TOP_SUBJECTS_PER_COMMUNITY subjects by result count and
// distributes this window proportionally among them, so no single
// hub entity can crowd out others while still respecting a hard total cap.
const RELATIONSHIP_WINDOW = 50;
const TOP_SUBJECTS_PER_COMMUNITY = 5;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * chunk_id -> {score, community_id, quote}, produced by the preprocessor.
 * "score" is a normalized [0,1] relevance value between the user's query
 * and that chunk — see qdrant-tools.ts's searchEvidence for why this is
 * normalized at the source regardless of retrieval path (dense-only
 * cosine similarity vs. hybrid RRF fusion are not the same scale).
 */
export interface ChunkDetailEntry {
  score?: number | null;
  community_id?: string | null;
  quote?: string;
}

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
 * Every chunk_id a result is evidenced by, as strings (matching the string
 * keys chunkDetails/chunkTexts use). Triples carry a single top-level
 * chunk_id (markdown-tools.ts's slimResult reads it off the Neo4j
 * relationship's own properties). Paths carry a chunk_ids LIST inside
 * their unwrapped chain dict (markdown-tools.ts's slimPath surfaces each
 * hop's chunk_id the same way slimResult does for triples) since a
 * multi-hop path can be evidenced by more than one source chunk.
 */
function resultChunkIds(result: any): string[] {
  const chunkId = result?.chunk_id;
  if (chunkId !== undefined && chunkId !== null && chunkId !== "") {
    return [String(chunkId)];
  }

  const pathData = unwrapPath(result);
  if (pathData !== null) {
    const ids: any[] = pathData.chunk_ids || [];
    return ids.filter((cid) => cid !== undefined && cid !== null && cid !== "").map(String);
  }

  return [];
}

/**
 * Score a single result by combining two query-aware signals — no
 * hardcoded category/type/predicate tables:
 *
 * 1. EMBEDDING SIMILARITY (primary, when available): the result's own
 *    evidence chunk(s) were already scored against the user's query by
 *    the preprocessor's evidence search. This is normalized to a
 *    comparable [0, 1] relevance value at the source (qdrant-tools.ts's
 *    searchEvidence) regardless of whether that chunk was matched via
 *    dense-only cosine similarity or hybrid dense+sparse RRF fusion.
 * 2. LEXICAL OVERLAP (secondary): plain token overlap between the query
 *    and the result's own text (names, predicate, properties). This stays
 *    useful for exact terms that embedding similarity can blur across a
 *    whole chunk, and costs nothing extra since it's derived purely from
 *    the query and the result itself — not from any hardcoded category
 *    mapping.
 *
 * Returns a float, roughly in [0, 2.0] but not hard-capped the way the
 * old version was, since embeddingScore is already normalized to [0, 1]
 * at the source.
 *
 * When NO chunkDetails are available for a result (chunk_id/chunk_ids
 * entirely missing, or the caller didn't pass chunkDetails at all), this
 * degrades gracefully to lexical-overlap-only scoring. With markdown-
 * tools.ts's slimPath surfacing chunk_ids per hop, this applies equally
 * to triples and paths.
 */
function scoreResult(
  result: any,
  queryTokens: Set<string>,
  chunkDetails: Record<string, ChunkDetailEntry>
): number {
  if (!result || typeof result !== "object") return 0.0;

  const cleanQuery = setDifference(queryTokens, NOISE_TOKENS);

  // ---- Signal 1: embedding similarity via evidenced chunk(s) ----------
  let embeddingScore = 0.0;
  const chunkIds = resultChunkIds(result);
  if (chunkIds.length && chunkDetails) {
    const chunkScores = chunkIds
      .map((cid) => chunkDetails[cid]?.score)
      .filter((s): s is number => typeof s === "number");
    if (chunkScores.length) {
      // A triple/path can be evidenced by more than one chunk_id — take
      // the best, not the average, so the strongest real evidence wins.
      embeddingScore = Math.max(...chunkScores);
    }
  }

  // ---- Signal 2: lexical overlap (query-derived, not category-derived) -
  const flatText = flattenText(result);
  const resultTokens = setDifference(tokenize(flatText), NOISE_TOKENS);
  const tokenOverlap = cleanQuery.size
    ? setIntersectionSize(cleanQuery, resultTokens) / Math.max(cleanQuery.size, 1)
    : 0.0;

  // For evidence chunk results — same lexical-only treatment as before,
  // since these results ARE the evidence text itself.
  if ("evidence_quote" in result || "evidence_quote_en" in result) {
    const quoteTokens = setDifference(
      tokenize((result.evidence_quote_en || "") + " " + (result.evidence_quote || "")),
      NOISE_TOKENS
    );
    const quoteOverlap = cleanQuery.size
      ? setIntersectionSize(cleanQuery, quoteTokens) / Math.max(cleanQuery.size, 1)
      : 0.0;
    return tokenOverlap + quoteOverlap;
  }

  // For path/chain results — chunk_ids (one per hop, deduplicated) are
  // surfaced by markdown-tools.ts's slimPath, so paths get the same
  // embedding-similarity signal triples do. embeddingScore above already
  // covers this; this branch adds the path-specific lexical signal:
  // overlap against the chain's own node names.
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
    const lexicalSignal = Math.max(tokenOverlap, chainOverlap);
    return embeddingScore + lexicalSignal;
  }

  // Triple case: combine both signals. Embedding similarity is the
  // primary term since it's a real measurement of query relevance;
  // lexical overlap rescues exact-term matches the embedding may have
  // blurred, without letting raw keyword stuffing alone dominate.
  const subjName = result.subject && typeof result.subject === "object" ? result.subject.name || "" : "";
  const objName = result.object && typeof result.object === "object" ? result.object.name || "" : "";
  const predName = typeof result.predicate === "string" ? result.predicate : "";
  const nameTokens = setDifference(
    new Set([...tokenize(subjName), ...tokenize(objName), ...tokenize(predName)]),
    NOISE_TOKENS
  );
  const nameOverlap = cleanQuery.size
    ? setIntersectionSize(cleanQuery, nameTokens) / Math.max(cleanQuery.size, 1)
    : 0.0;

  const lexicalSignal = Math.max(tokenOverlap, nameOverlap);

  return embeddingScore + lexicalSignal;
}

// ---------------------------------------------------------------------------
// Dedup key & community extraction
// ---------------------------------------------------------------------------

/** Build a dedup key for a slimmed result. */
function resultKey(result: any): string {
  if ("subject" in result && "predicate" in result && "object" in result) {
    const subj = result.subject;
    const obj = result.object;
    if (subj && typeof subj === "object" && obj && typeof obj === "object") {
      const subjId = subj.canonical_id || "";
      const objId = obj.canonical_id || "";
      const pred = result.predicate || "";
      return JSON.stringify(["triple", subjId, pred, objId]);
    }
  }

  if ("chunk_id" in result && result.chunk_id) {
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
 * Validate that a parsed result has the minimum required structure to be
 * processable as a triple, path, or chunk.
 */
function isValidResult(result: any): boolean {
  if (!result || typeof result !== "object") return false;

  if ("subject" in result && "predicate" in result && "object" in result) {
    const subj = result.subject;
    const obj = result.object;
    return (
      subj && typeof subj === "object" &&
      obj && typeof obj === "object" &&
      typeof result.predicate === "string" && result.predicate.trim() !== ""
    );
  }

  const pathData = unwrapPath(result);
  if (pathData !== null && Array.isArray(pathData.chain)) {
    return pathData.chain.length > 0;
  }

  if ("chunk_id" in result && result.chunk_id) {
    return true;
  }

  return false;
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
      const parsed = JSON.parse(match[1]);
      if (!isValidResult(parsed)) continue;
      results.push(parsed);
    } catch {
      continue;
    }
  }
  return results;
}

/**
 * Parse the <!-- CHUNK_START/END --> blocks written by worker.ts out of one
 * worker markdown file. Returns a map of chunk_id -> {community_id, text}
 * that the aggregator merges into the chunkTexts dict before rendering, so
 * worker-discovered chunks (from Neo4j edge chunk_id properties) are
 * available for the relevant-content section even when the preprocessor's
 * Qdrant evidence search didn't surface them.
 */
async function extractChunkTextsFromFile(
  filepath: string
): Promise<Record<string, ChunkTextEntry>> {
  const fs = await import("fs/promises");
  let fileContent: string;
  try {
    fileContent = await fs.readFile(filepath, "utf-8");
  } catch {
    return {};
  }

  const out: Record<string, ChunkTextEntry> = {};
  for (const match of fileContent.matchAll(CHUNK_TEXT_RE)) {
    const chunkId = match[1];
    const communityId = match[2] || null;
    const text = match[3].trim();
    if (chunkId && text) {
      out[chunkId] = { community_id: communityId, text };
    }
  }
  return out;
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
 * @param chunkDetails - state.preprocessor_chunk_details — chunk_id ->
 *   {score, community_id, quote}. "score" is a normalized [0,1] relevance
 *   value between the user's (expanded) query and that chunk, computed by
 *   the preprocessor's evidence search. This is the primary signal
 *   scoreResult uses for ranking instead of any hardcoded node-type or
 *   predicate weight table. Distinct from chunkTexts, which carries
 *   fetched S3 text but drops the score field. When omitted, scoring
 *   degrades to lexical overlap only.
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
  chunkDetails: Record<string, ChunkDetailEntry> = {},
  maxResults: number = 200
): Promise<AggregateResult> {
  const queryTokens = tokenize(userQuery);

  const seen: Record<string, ScoredItem> = {};

  // Merged chunk texts: start from the preprocessor's pre-fetched set, then
  // layer in any worker-fetched chunks (from Neo4j edge chunk_id properties)
  // found in the markdown files. Worker chunks that the preprocessor already
  // fetched are skipped (preprocessor version kept — same content, no need
  // to overwrite). This gives the aggregator the full picture: Qdrant-scored
  // evidence chunks AND graph-traversal-discovered chunks.
  const mergedChunkTexts: Record<string, ChunkTextEntry> = { ...chunkTexts };

  for (const filepath of markdownFiles) {
    const results = await extractResultsFromFile(filepath);
    for (const result of results) {
      const key = resultKey(result);
      const score = scoreResult(result, queryTokens, chunkDetails);

      const existing = seen[key];
      if (!existing || score > existing.score) {
        seen[key] = { result, score };
      }
    }

    // Merge worker-fetched chunk texts — skips ids already in mergedChunkTexts
    // so the preprocessor's Qdrant-scored version is never overwritten.
    const workerChunks = await extractChunkTextsFromFile(filepath);
    for (const [id, entry] of Object.entries(workerChunks)) {
      if (!(id in mergedChunkTexts)) {
        mergedChunkTexts[id] = entry;
      }
    }
  }

  const seenValues = Object.values(seen);
  // Passages the preprocessor fetched still make an answer when the graph
  // returned nothing for them; only with neither is there no file.
  const hasChunkText = Object.values(mergedChunkTexts).some((c) => c?.text);
  if (!seenValues.length && !hasChunkText) {
    return { filepath: null, result_count: 0 };
  }

  // Global top-N by score would let communities with higher-scoring
  // results push others out entirely. Keep each community's best results
  // first (a per-community floor), then fill the cap by score.
  const ranked = selectWithCommunityFloor(
    seenValues.sort((a, b) => b.score - a.score),
    (item) => {
      const cids = resultCommunityIds(item.result);
      return cids.length ? cids : ["unknown"];
    },
    maxResults
  );

  const filepath = await writeAggregatedFile(
    ranked, userQuery, entityDetails, predicateDetails, mergedChunkTexts, communityLabels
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
/**
 * Deduplicate rendered relationship/path lines within a community section
 * before writing to markdown.
 *
 * Multiple workers (graph_hop, find_paths, predicate_scan) can surface the
 * same triple from different angles — e.g. graph_hop traversing from entity A
 * reaches (A)-[r]->(B), and predicate_scan anchored on r's type also returns
 * (A)-[r]->(B). resultKey deduplicates at the JSON-result level before
 * ranking, but two results can have different keys (different chunk_ids,
 * different path shapes) yet render to the exact same relationship line.
 * This pass removes those rendered duplicates so the synthesizer never sees
 * the same triple written twice in the markdown.
 *
 * Operates on the already-rendered strings (after renderRelationshipLine /
 * not on the raw result objects, so it catches collisions across result shapes
 * (a triple and a 1-hop path that happen to describe the same edge both
 * render to "A -> (pred) -> B").
 */
function deduplicateRelationshipLines(lines: string[]): string[] {
  const seen = new Set<string>();
  return lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return true; // preserve blank separator lines
    if (seen.has(trimmed)) return false;
    seen.add(trimmed);
    return true;
  });
}

/**
 * Select results for one community using stratified sampling:
 *   1. Separate triples (have a subject) from paths/other (no subject anchor).
 *   2. Among triples, count results per subject name and keep the top
 *      TOP_SUBJECTS_PER_COMMUNITY subjects by count.
 *   3. Allocate RELATIONSHIP_WINDOW slots proportionally across those subjects
 *      (rounding down, remainder given to the highest-count subject so the
 *      window is always fully used).
 *   4. Paths are included after triples up to any remaining window space.
 *
 * Returns the selected results preserving score-rank order within each
 * subject bucket. Rendering is flat (renderRelationshipLine / renderPathLine)
 * — consistent across depth-1 triples and depth>1 path chains.
 */
function stratifyResults(results: any[]): any[] {
  const triples: any[] = [];
  const nonTriples: any[] = [];

  for (const r of results) {
    const subjName = r?.subject?.name;
    if (typeof subjName === "string" && subjName.trim()) {
      triples.push(r);
    } else {
      nonTriples.push(r);
    }
  }

  // Count results per subject (preserving first-seen rank order for ties).
  const countBySubj: Map<string, number> = new Map();
  for (const r of triples) {
    const name = r.subject.name as string;
    countBySubj.set(name, (countBySubj.get(name) ?? 0) + 1);
  }

  // Top N subjects by count, preserving rank order within ties by keeping
  // Map insertion order (triples are already score-sorted from the ranker).
  const topSubjects = [...countBySubj.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_SUBJECTS_PER_COMMUNITY)
    .map(([name]) => name);

  const topSet = new Set(topSubjects);
  const totalTopCount = topSubjects.reduce((s, n) => s + (countBySubj.get(n) ?? 0), 0);

  // Proportional slot allocation — floor each, give remainder to the largest.
  const rawSlots = topSubjects.map((name) => {
    const c = countBySubj.get(name) ?? 0;
    return Math.floor((c / Math.max(totalTopCount, 1)) * RELATIONSHIP_WINDOW);
  });
  const allocated = rawSlots.reduce((s, v) => s + v, 0);
  const remainder = RELATIONSHIP_WINDOW - allocated;
  if (rawSlots.length > 0) rawSlots[0] += remainder; // give remainder to highest-count subject

  const slotBySubj: Map<string, number> = new Map(
    topSubjects.map((name, i) => [name, rawSlots[i]])
  );

  // Pick results subject by subject in top-subject order, up to each slot.
  const usedBySubj: Map<string, number> = new Map();
  const selected: any[] = [];

  // First pass: triples for top subjects.
  for (const r of triples) {
    const name = r.subject.name as string;
    if (!topSet.has(name)) continue;
    const used = usedBySubj.get(name) ?? 0;
    const slot = slotBySubj.get(name) ?? 0;
    if (used < slot) {
      selected.push(r);
      usedBySubj.set(name, used + 1);
    }
  }

  // Second pass: paths/non-triples, up to remaining window space.
  const remaining = RELATIONSHIP_WINDOW - selected.length;
  for (const r of nonTriples.slice(0, remaining)) selected.push(r);

  return selected;
}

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
  if (!result || typeof result !== "object") return null;
  if (!("subject" in result && "predicate" in result && "object" in result)) return null;

  const subj = result.subject;
  const obj = result.object;
  const pred = result.predicate;

  if (!subj || typeof subj !== "object") return null;
  if (!obj || typeof obj !== "object") return null;
  if (typeof pred !== "string" || !pred.trim()) return null;

  const subjName = typeof subj.name === "string" && subj.name.trim() ? subj.name : null;
  const objName = typeof obj.name === "string" && obj.name.trim() ? obj.name : null;
  if (!subjName || !objName) return null;

  let line = `${subjName} -> (${pred}) -> ${objName}`;

  const properties = result.properties;
  if (properties && typeof properties === "object") {
    const extra = Object.entries(properties)
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => `${k}: ${v}`);
    if (extra.length) line += " | " + extra.join(" | ");
  }

  return line;
}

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
  // Communities with fetched passages but no graph result still get a
  // section (passages only) after the others, instead of vanishing.
  for (const entry of Object.values(chunkTexts)) {
    const cid = entry?.community_id;
    if (cid && entry.text && !byCommunity[cid]) {
      byCommunity[cid] = [];
      communityOrder.push(cid);
    }
  }

  const lines: string[] = [];
  lines.push(`# Aggregated results for: ${userQuery}\n`);

  for (const cid of communityOrder) {
    // Stratified selection: top TOP_SUBJECTS_PER_COMMUNITY subjects,
    // proportionally allocated within RELATIONSHIP_WINDOW slots.
    const results = stratifyResults(byCommunity[cid]);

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

    // Flat render — consistent for both depth-1 triples and depth>1 path
    // chains (which have no single subject to group on). Deduplicate rendered
    // lines to remove cross-worker duplicate edges.
    const relLines: string[] = [];
    for (const result of results) {
      let relLine = renderRelationshipLine(result);
      if (relLine === null) relLine = renderPathLine(result);
      if (relLine) relLines.push(relLine);
    }
    for (const line of deduplicateRelationshipLines(relLines)) lines.push(line);

    for (const result of results) {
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

    // Build a relationship-aware chunk ordering:
    // 1. Collect chunk_ids referenced by the rendered relationships, count
    //    frequency (a chunk backing more relationships is more central).
    // 2. Prepend those high-count chunks first, then append any remaining
    //    preprocessor chunks not already covered, all within charBudget.
    //    This ensures the chunk text section actually backs what was rendered
    //    above, rather than just reflecting Qdrant's top-scored evidence.
    const chunkCountMap: Map<string, number> = new Map();
    for (const result of results) {
      for (const cid2 of resultChunkIds(result)) {
        chunkCountMap.set(cid2, (chunkCountMap.get(cid2) ?? 0) + 1);
      }
    }

    // Chunks from rendered relationships, sorted by reference count desc.
    const relationshipChunkIds = [...chunkCountMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);

    // All preprocessor-fetched chunks for this community (keyed by chunk_id).
    const communityChunkMap: Map<string, ChunkTextEntry> = new Map(
      Object.entries(chunkTexts).filter(([, info]) => info.community_id === cid && info.text)
    );

    // Ordered chunk list: relationship-referenced first (if available in
    // chunkTexts), then remaining preprocessor chunks not already included.
    const seenChunkIds = new Set<string>();
    const orderedChunks: ChunkTextEntry[] = [];

    for (const id of relationshipChunkIds) {
      const entry = communityChunkMap.get(id);
      if (entry && !seenChunkIds.has(id)) {
        orderedChunks.push(entry);
        seenChunkIds.add(id);
      }
    }
    for (const [id, entry] of communityChunkMap) {
      if (!seenChunkIds.has(id)) {
        orderedChunks.push(entry);
        seenChunkIds.add(id);
      }
    }

    if (orderedChunks.length) {
      const charBudget = 8000;
      let usedChars = 0;
      for (let idx = 0; idx < orderedChunks.length; idx++) {
        if (usedChars >= charBudget) {
          const remainingCount = orderedChunks.length - idx;
          lines.push(`*[${remainingCount} more chunk(s) omitted — community content cap reached]*`);
          break;
        }
        let text = orderedChunks[idx].text || "";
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
/**
 * FAST ROUTE writer: render the preprocessor's evidence passages into the
 * same community-grouped file format writeAggregatedFile produces, with no
 * graph results — so the synthesizer (and the follow-up reuse path, which
 * uploads this file to S3) work unchanged.
 *
 * Communities are ordered by their best passage score. Within a community,
 * passages are ordered by score; a chunk whose S3 text is missing falls
 * back to its evidence quote, so one failed S3 read never empties a
 * section. Same 8000-char per-community cap as the full route.
 *
 * Returns null when there is nothing to write (the synthesizer then gives
 * its normal no-results answer).
 */
export async function writeEvidenceOnlyFile(
  userQuery: string,
  chunkIds: string[],
  chunkTexts: Record<string, ChunkTextEntry>,
  chunkDetails: Record<string, ChunkDetailEntry>,
  communityLabels: Record<string, string> = {},
  outputDir?: string
): Promise<{ filepath: string | null; passageCount: number }> {
  const byCommunity: Record<string, { id: string; score: number; text: string }[]> = {};
  for (const id of chunkIds) {
    const detail = chunkDetails[id];
    const entry = chunkTexts[id];
    const cid = entry?.community_id || detail?.community_id || "unknown";
    const text = (entry && !entry.error && entry.text?.trim()) ? entry.text.trim() : (detail?.quote || "").trim();
    if (!text) continue;
    (byCommunity[cid] ||= []).push({ id, score: detail?.score ?? 0, text });
  }

  const communities = Object.keys(byCommunity);
  if (!communities.length) return { filepath: null, passageCount: 0 };

  for (const cid of communities) byCommunity[cid].sort((a, b) => b.score - a.score);
  communities.sort((a, b) => (byCommunity[b][0]?.score ?? 0) - (byCommunity[a][0]?.score ?? 0));

  const lines: string[] = [`# Retrieved source passages for: ${userQuery}\n`];
  let passageCount = 0;
  for (const cid of communities) {
    lines.push(`<!-- COMMUNITY_START: ${cid} -->`);
    const label = communityLabels[cid];
    lines.push(label && label !== cid ? `# ${label} (internal id: ${cid})\n` : `# ${cid}\n`);
    lines.push("## relevant content (source passages)\n");
    const charBudget = 8000;
    let used = 0;
    for (const p of byCommunity[cid]) {
      if (used >= charBudget) break;
      let text = p.text;
      if (text.length > charBudget - used) {
        text = text.substring(0, charBudget - used) + "\n\n[truncated — community content cap reached]";
      }
      lines.push(text);
      lines.push("");
      used += text.length;
      passageCount++;
    }
    lines.push(`<!-- COMMUNITY_END: ${cid} -->\n`);
  }

  const fs = await import("fs/promises");
  const path = await import("path");
  const dir = outputDir || getMdManager().getOutputDir();
  await fs.mkdir(dir, { recursive: true });
  const filepath = path.join(dir, `${Date.now()}_evidence_fast.md`);
  await fs.writeFile(filepath, lines.join("\n"), "utf-8");
  return { filepath, passageCount };
}
