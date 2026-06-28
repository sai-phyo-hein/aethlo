/**
 * Worker agent for multi-agent reasoning system.
 *
 * TS port of worker.py.
 *
 * Takes either a new-style WorkerSpec ({tool: "graph_hop", ...}) or a
 * legacy strategy dict ({approach: "expansion", canonicalIds: {...}}) from
 * the orchestrator and executes it directly — no LLM round-trips.
 *
 * TOOL VOCABULARY (restricted, per orchestrator strategy):
 * Only three retrieval tools exist now — graph_hop ("neighborhoods"),
 * find_paths ("path between"), and community_explore ("large communities"
 * fallback). search_evidence, direct, fetch_chunks, surround_chunks,
 * fetch_s3_chunks, and surround_s3_chunks have been REMOVED entirely — not
 * deprioritized, not kept as dead code. The orchestrator (see
 * orchestrator.ts's VALID_TOOLS) never emits specs for them, and the
 * preprocessor's own S3 fetch step already retrieves chunk text directly,
 * so there is no chunk-level retrieval left for a worker to do.
 *
 * TOOL_MAP is the single source of truth for "what can a worker actually
 * do" — it must stay in sync with orchestrator.ts's VALID_TOOLS. It
 * intentionally maps both new tool names (graph_hop, find_paths,
 * community_explore) and legacy approach names (expansion, path,
 * community_exploration) onto the same executor functions, so the
 * ReAct-fallback orchestrator path (which still emits "approach" strings,
 * now restricted to the same three) keeps working without modification.
 *
 * BUG FIXED VS PREVIOUS TS VERSION: the previous executeStrategy only ever
 * read strategy.approach (the legacy shape) and fell through to
 * executeDirect as its default for anything else — including new-style
 * {tool: "graph_hop", ...} specs the rewritten orchestrator.ts actually
 * emits, since those have no .approach field at all. That default would
 * have silently routed every new-architecture spec through the now-removed
 * direct-lookup query. Fixed by normalizing BOTH shapes the same way
 * worker.py does, and defaulting to community_explore (the safest
 * no-anchor fallback) instead of the removed "direct".
 *
 * ALSO FIXED: the previous version never returned resultsCount in its
 * output dict, even though state.ts's updateStateFromWorker already reads
 * workerOutput.resultsCount to accumulate totalResultsCount — meaning
 * totalResultsCount was always 0 in the deployed system regardless of how
 * many results a strategy actually found. Each execute* function below
 * now returns resultCount alongside filepath, and executeStrategy surfaces
 * it as resultsCount.
 *
 * ALSO FIXED: graph_hop's RETURN clause now uses `start AS subject` and
 * `connected AS object` so slimResult in markdown-tools.ts recognises the
 * triple shape and serialises results correctly. The previous aliases
 * (start, connected) fell through to the generic key-by-key path, producing
 * {start, r, connected} objects that isValidResult in aggregator.ts rejected
 * entirely, meaning the aggregator always reported 0 unique results.
 *
 * ALSO FIXED: find_paths no longer returns `relationships(path) AS rels`.
 * slimResult already extracts everything from the path object itself via
 * slimPath (predicate type, chunk_id, community_id, extra edge properties
 * per hop) — the separate rels column was pure duplication that inflated
 * the raw Neo4j payload before slimming with no benefit to any downstream
 * consumer.
 *
 * ALSO FIXED: predicate_ids from the worker spec are now wired into the
 * Cypher queries as a relationship filter (`r.canonical_id IN $predicate_ids`
 * for graph_hop, `ALL(r IN relationships(p) WHERE r.canonical_id IN
 * $predicate_ids)` for find_paths). Previously predicate_ids were present
 * on every spec the orchestrator emitted but silently dropped at dispatch —
 * the preprocessor's filtered predicates never influenced which edges were
 * actually traversed. The filter is applied only when predicate_ids is
 * non-empty, so specs with an empty predicate_ids list behave exactly as
 * before. community_explore has no entity anchor so predicate filtering
 * there would be incorrect; it remains unchanged.
 */

import { _getManager as _getNeo4jManager } from "./tools/neo4j-tools";
import { MarkdownToolsManager } from "./tools/markdown-tools";
import { fetchS3Chunks, ChunkRef } from "./tools/chunk-tools";

type QueryParams = { [key: string]: any };

interface ExecResult {
  filepath: string;
  resultCount: number;
}

/**
 * Get markdown manager instance for worker execution.
 * Uses /tmp for Lambda function compatibility.
 */
function getMarkdownManager(requestId?: string): MarkdownToolsManager {
  const basePath = requestId ? `/tmp/${requestId}/query_results` : "/tmp/query_results";
  return new MarkdownToolsManager(basePath);
}

/**
 * Fetch S3 chunk texts for all unique chunk_ids found on a set of Neo4j
 * results. Each result carries chunk_id + community_id directly on the
 * slimmed row (set by markdown-tools.ts's slimResult/slimPath). Deduplication
 * is handled by fetchS3Chunks internally. Best-effort: any per-chunk fetch
 * failure produces an error entry in the text field, never throws.
 *
 * Returns a map of chunk_id -> {community_id, text} ready to pass directly
 * to writeQueryResults's chunkTexts parameter.
 */
async function fetchChunkTexts(
  results: { [key: string]: any }[]
): Promise<{ [chunkId: string]: { community_id: string | null; text: string } }> {
  // Collect (community_id, chunk_id) pairs from every result row.
  // Triples carry chunk_id + community_id at the top level.
  // Paths carry chunk_ids[] + community_ids[] inside the unwrapped chain.
  const refs: ChunkRef[] = [];
  const communityById: Map<string, string> = new Map();

  for (const row of results) {
    // Triple shape
    if (row.chunk_id !== undefined && row.chunk_id !== null && row.chunk_id !== "") {
      const chunkId = Number(row.chunk_id);
      const communityId = row.community_id ?? null;
      if (Number.isInteger(chunkId) && communityId) {
        refs.push({ community_id: communityId, chunk_id: chunkId });
        communityById.set(String(chunkId), communityId);
      }
    }
    // Path shape — chunk_ids list inside the path wrapper
    const pathData = row.p ?? row.path ?? null;
    if (pathData && Array.isArray(pathData.chunk_ids) && Array.isArray(pathData.community_ids)) {
      const cids: string[] = pathData.community_ids.filter(Boolean);
      for (const rawId of pathData.chunk_ids) {
        if (rawId === undefined || rawId === null || rawId === "") continue;
        const chunkId = Number(rawId);
        if (!Number.isInteger(chunkId)) continue;
        const communityId = cids[0] ?? null; // path may span communities; use first
        if (communityId) {
          refs.push({ community_id: communityId, chunk_id: chunkId });
          communityById.set(String(chunkId), communityId);
        }
      }
    }
  }

  if (!refs.length) return {};

  let fetched: any[];
  try {
    fetched = await fetchS3Chunks(refs);
  } catch {
    return {};
  }

  const out: { [chunkId: string]: { community_id: string | null; text: string } } = {};
  for (const entry of fetched) {
    if (!("community_id" in entry)) continue; // batch-level error sentinel
    const key = String(entry.chunk_id);
    out[key] = {
      community_id: entry.community_id ?? communityById.get(key) ?? null,
      text: entry.text || "",
    };
  }
  return out;
}

/**
 * Run graph expansion from entity IDs and save results.
 *
 * predicateIds filters traversed edges to only those whose canonical_id is
 * in the preprocessor's filtered predicate set. Empty list = no filter
 * (traverse all edge types), which preserves the previous behaviour for
 * specs that don't supply predicates.
 */
async function executeExpansion(
  entityIds: string[],
  communityIds: string[],
  predicateIds: string[],
  parameters: { [key: string]: any },
  strategyName: string,
  requestId?: string
): Promise<ExecResult> {
  const neo = _getNeo4jManager();
  const md = getMarkdownManager(requestId);

  const depth = parameters.depth ?? 1;
  const limit = parameters.limit ?? 50;
  const relTypes = parameters.relationship_types || null;

  const relFilter = relTypes ? `:${relTypes.join(":")}` : "";
  const params: QueryParams = { entity_ids: entityIds };

  let cypher: string;

  if (depth === 1) {
    // Use `start AS subject` and `connected AS object` so slimResult in
    // markdown-tools.ts recognises the triple shape ({subject, r, object})
    // and serialises correctly. The previous aliases (start, connected) fell
    // through to the generic path, producing objects aggregator.ts rejected.
    const pattern = `(start)-[r${relFilter}]-(connected)`;
    const returnClause = "RETURN start AS subject, r, connected AS object, r.community_id AS community_id";

    let communityFilter = "";
    if (communityIds && communityIds.length > 0) {
      communityFilter = "AND r.community_id IN $community_ids";
      params.community_ids = communityIds;
    }

    let predicateFilter = "";
    if (predicateIds && predicateIds.length > 0) {
      predicateFilter = "AND r.canonical_id IN $predicate_ids";
      params.predicate_ids = predicateIds;
    }

    cypher = `MATCH (start)
WHERE start.canonical_id IN $entity_ids
MATCH ${pattern}
WHERE true ${communityFilter} ${predicateFilter}
${returnClause}
LIMIT ${limit}`;
  } else {
    const pattern = `path = (start)-[r${relFilter}*1..${depth}]-(connected)`;
    // No `rels` column — slimPath already extracts predicate type, chunk_id,
    // community_id, and extra edge properties directly from the path object.
    const returnClause = "RETURN path";

    const conditions: string[] = [];
    if (communityIds && communityIds.length > 0) {
      conditions.push("ALL(rel IN relationships(path) WHERE rel.community_id IN $community_ids)");
      params.community_ids = communityIds;
    }
    if (predicateIds && predicateIds.length > 0) {
      conditions.push("ALL(rel IN relationships(path) WHERE rel.canonical_id IN $predicate_ids)");
      params.predicate_ids = predicateIds;
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    cypher = `MATCH (start)
WHERE start.canonical_id IN $entity_ids
MATCH ${pattern}
${whereClause}
${returnClause}
LIMIT ${limit}`;
  }

  const results = await neo.executeCypherQuery(cypher, params, limit);
  const chunkTexts = await fetchChunkTexts(results);
  const filepath = await md.writeQueryResults(strategyName, cypher, results, undefined, chunkTexts);
  return { filepath, resultCount: results.length };
}

/**
 * Run shortest-path search between entity pairs and save results.
 *
 * predicateIds restricts the path to edges whose canonical_id is in the
 * preprocessor's filtered predicate set. Empty list = no filter.
 */
async function executePath(
  entityIds: string[],
  communityIds: string[],
  predicateIds: string[],
  parameters: { [key: string]: any },
  strategyName: string,
  requestId?: string
): Promise<ExecResult> {
  const neo = _getNeo4jManager();
  const md = getMarkdownManager(requestId);

  const limit = parameters.limit ?? 20;
  const maxDepth = parameters.depth ?? 3;

  const params: QueryParams = { entity_ids: entityIds };

  const conditions: string[] = [];
  if (communityIds && communityIds.length > 0) {
    conditions.push("ALL(r IN relationships(p) WHERE r.community_id IN $community_ids)");
    params.community_ids = communityIds;
  }
  if (predicateIds && predicateIds.length > 0) {
    conditions.push("ALL(r IN relationships(p) WHERE r.canonical_id IN $predicate_ids)");
    params.predicate_ids = predicateIds;
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const cypher = `MATCH (a), (b)
WHERE a.canonical_id IN $entity_ids
  AND b.canonical_id IN $entity_ids
  AND a <> b
MATCH p = shortestPath((a)-[*1..${maxDepth}]-(b))
${whereClause}
RETURN p
LIMIT ${limit}`;

  const results = await neo.executeCypherQuery(cypher, params, limit);
  const chunkTexts = await fetchChunkTexts(results);
  const filepath = await md.writeQueryResults(strategyName, cypher, results, undefined, chunkTexts);
  return { filepath, resultCount: results.length };
}

/**
 * Run broad community exploration by querying all relationships in the community.
 *
 * No predicate filter here — community_explore fires only when there are no
 * entity or predicate anchors at all, so filtering by predicate_ids would be
 * incorrect (there are none, by definition of this branch).
 */
async function executeCommunityExploration(
  communityIds: string[],
  parameters: { [key: string]: any },
  strategyName: string,
  requestId?: string
): Promise<ExecResult> {
  const neo = _getNeo4jManager();
  const md = getMarkdownManager(requestId);

  const limit = parameters.limit ?? 100;
  const params: QueryParams = { community_ids: communityIds };

  const cypher = `MATCH (subject)-[r]->(object)
WHERE r.community_id IN $community_ids
RETURN subject, r, object, r.community_id AS community_id
LIMIT ${limit}`;

  const results = await neo.executeCypherQuery(cypher, params, limit);
  const chunkTexts = await fetchChunkTexts(results);
  const filepath = await md.writeQueryResults(strategyName, cypher, results, undefined, chunkTexts);
  return { filepath, resultCount: results.length };
}

/**
 * Scan all relationships matching the filtered predicate_ids, scoped to the
 * community. Returns triples (subject/r/object) so every downstream consumer
 * (slimResult, isValidResult, renderRelationshipLine in aggregator.ts) handles
 * them identically to graph_hop depth-1 results.
 *
 * Fires whenever predicates are present — with entities (alongside graph_hop/
 * find_paths) or without (as the sole worker). Gives the synthesizer a
 * predicate-anchored view: "which nodes does this relationship type connect"
 * independently of which specific entities were resolved.
 */
async function executePredicateScan(
  communityIds: string[],
  predicateIds: string[],
  parameters: { [key: string]: any },
  strategyName: string,
  requestId?: string
): Promise<ExecResult> {
  const neo = _getNeo4jManager();
  const md = getMarkdownManager(requestId);

  const limit = parameters.limit ?? 50;
  const params: QueryParams = { predicate_ids: predicateIds };

  const conditions: string[] = ["r.canonical_id IN $predicate_ids"];
  if (communityIds && communityIds.length > 0) {
    conditions.push("r.community_id IN $community_ids");
    params.community_ids = communityIds;
  }

  const cypher = `MATCH (subject)-[r]->(object)
WHERE ${conditions.join("\n  AND ")}
RETURN subject AS subject, r, object AS object, r.community_id AS community_id
LIMIT ${limit}`;

  const results = await neo.executeCypherQuery(cypher, params, limit);
  const chunkTexts = await fetchChunkTexts(results);
  const filepath = await md.writeQueryResults(strategyName, cypher, results, undefined, chunkTexts);
  return { filepath, resultCount: results.length };
}

// ---------------------------------------------------------------------------
// TOOL_MAP — single source of truth for "what can a worker actually do".
// Keys cover both the new spec vocabulary (orchestrator.ts's VALID_TOOLS)
// and the legacy "approach" strings the ReAct-fallback orchestrator path
// still emits, so both code paths dispatch through the same table.
// ---------------------------------------------------------------------------

type DispatchFn = (
  spec: { [key: string]: any },
  name: string,
  requestId?: string
) => Promise<ExecResult>;

function dispatchGraphHop(spec: { [key: string]: any }, name: string, requestId?: string): Promise<ExecResult> {
  return executeExpansion(
    spec.entity_ids ?? [],
    spec.community_ids ?? [],
    spec.predicate_ids ?? [],
    spec.parameters ?? {},
    name,
    requestId
  );
}

function dispatchFindPaths(spec: { [key: string]: any }, name: string, requestId?: string): Promise<ExecResult> {
  return executePath(
    spec.entity_ids ?? [],
    spec.community_ids ?? [],
    spec.predicate_ids ?? [],
    spec.parameters ?? {},
    name,
    requestId
  );
}

function dispatchCommunityExplore(spec: { [key: string]: any }, name: string, requestId?: string): Promise<ExecResult> {
  return executeCommunityExploration(
    spec.community_ids ?? [],
    spec.parameters ?? {},
    name,
    requestId
  );
}

function dispatchPredicateScan(spec: { [key: string]: any }, name: string, requestId?: string): Promise<ExecResult> {
  return executePredicateScan(
    spec.community_ids ?? [],
    spec.predicate_ids ?? [],
    spec.parameters ?? {},
    name,
    requestId
  );
}

const TOOL_MAP: Record<string, DispatchFn> = {
  // New spec vocabulary
  graph_hop: dispatchGraphHop,
  find_paths: dispatchFindPaths,
  community_explore: dispatchCommunityExplore,
  predicate_scan: dispatchPredicateScan,
  // Legacy "approach" strings — same executors, different entry key, so
  // the ReAct-fallback orchestrator path keeps working unmodified.
  expansion: dispatchGraphHop,
  path: dispatchFindPaths,
  community_exploration: dispatchCommunityExplore,
};

/**
 * Worker agent that executes a single query strategy directly — no LLM round-trips.
 */
export class WorkerAgent {
  /**
   * Execute a worker spec (new-style) or legacy strategy dict.
   *
   * Accepts both shapes:
   *   New:    {tool: "graph_hop", entity_ids: [...], predicate_ids: [...], parameters: {...}}
   *   Legacy: {approach: "expansion", canonicalIds: {entities: [...], predicates: [...]}, ...}
   *
   * Legacy dicts are normalized into the new shape before dispatch so
   * there is exactly one execution path, not two parallel ones.
   *
   * @param strategy - WorkerSpec or legacy strategy dict from the orchestrator
   * @param _userQuery - Original user query (unused, kept for API compatibility)
   * @param requestId - Optional request ID for file isolation
   * @returns Dictionary with execution results and metadata
   */
  async executeStrategy(
    strategy: { [key: string]: any },
    _userQuery?: string,
    requestId?: string
  ): Promise<{ [key: string]: any }> {
    const name = strategy.name ?? "unnamed";
    const spec = WorkerAgent.normalize(strategy);
    const tool = spec.tool ?? "community_explore";

    const dispatchFn = TOOL_MAP[tool] ?? dispatchCommunityExplore;

    try {
      const result = await dispatchFn(spec, name, requestId);
      return {
        strategyName: name,
        status: "success",
        markdownFile: result.filepath,
        resultsCount: result.resultCount,
        output: `Results written to: ${result.filepath}`,
      };
    } catch (error) {
      return {
        strategyName: name,
        status: "error",
        error: String(error),
        markdownFile: null,
        resultsCount: 0,
        output: `Error: ${error}`,
      };
    }
  }

  /**
   * Convert a legacy strategy dict into the new WorkerSpec shape.
   *
   * Legacy shape nests entity/predicate IDs under canonicalIds/canonical_ids
   * and uses "approach" instead of "tool". If the strategy already has a
   * "tool" key, it's passed through unchanged.
   */
  private static normalize(strategy: { [key: string]: any }): { [key: string]: any } {
    if ("tool" in strategy) return strategy;

    const canonicalIds = strategy.canonicalIds ?? strategy.canonical_ids ?? {};
    return {
      tool: strategy.approach ?? "community_explore",
      entity_ids: canonicalIds.entities ?? [],
      predicate_ids: canonicalIds.predicates ?? [],
      chunk_ids: strategy.chunk_ids ?? strategy.chunkIds ?? [],
      community_ids: strategy.communityIds ?? strategy.community_ids ?? [],
      parameters: strategy.parameters ?? {},
    };
  }
}

/**
 * Helper for parallel execution — llmModel unused, kept for API compatibility.
 */
export async function executeStrategyParallel(
  strategy: { [key: string]: any },
  userQuery?: string,
  _llmModel?: string,
  requestId?: string
): Promise<{ [key: string]: any }> {
  return new WorkerAgent().executeStrategy(strategy, userQuery, requestId);
}