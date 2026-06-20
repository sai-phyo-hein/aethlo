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
 */

import { _getManager as _getNeo4jManager } from "./tools/neo4j-tools";
import { MarkdownToolsManager } from "./tools/markdown-tools";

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
 * Run graph expansion from entity IDs and save results.
 */
async function executeExpansion(
  entityIds: string[],
  communityIds: string[],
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
    const pattern = `(start)-[r${relFilter}]-(connected)`;
    const returnClause = "RETURN start, r, connected, r.community_id AS community_id";

    let communityFilter = "";
    if (communityIds && communityIds.length > 0) {
      communityFilter = "AND r.community_id IN $community_ids";
      params.community_ids = communityIds;
    }

    cypher = `MATCH (start)
WHERE start.canonical_id IN $entity_ids
MATCH ${pattern}
WHERE true ${communityFilter}
${returnClause}
LIMIT ${limit}`;
  } else {
    const pattern = `path = (start)-[r${relFilter}*1..${depth}]-(connected)`;
    const returnClause = "RETURN path, relationships(path) AS rels";

    let communityFilter = "";
    if (communityIds && communityIds.length > 0) {
      communityFilter = "WHERE ALL(rel IN relationships(path) WHERE rel.community_id IN $community_ids)";
      params.community_ids = communityIds;
    }

    cypher = `MATCH (start)
WHERE start.canonical_id IN $entity_ids
MATCH ${pattern}
${communityFilter}
${returnClause}
LIMIT ${limit}`;
  }

  const results = await neo.executeCypherQuery(cypher, params, limit);
  const filepath = await md.writeQueryResults(strategyName, cypher, results);
  return { filepath, resultCount: results.length };
}

/**
 * Run shortest-path search between entity pairs and save results.
 */
async function executePath(
  entityIds: string[],
  communityIds: string[],
  parameters: { [key: string]: any },
  strategyName: string,
  requestId?: string
): Promise<ExecResult> {
  const neo = _getNeo4jManager();
  const md = getMarkdownManager(requestId);

  const limit = parameters.limit ?? 20;
  const maxDepth = parameters.depth ?? 3;

  const params: QueryParams = { entity_ids: entityIds };
  let communityFilter = "";
  if (communityIds && communityIds.length > 0) {
    communityFilter = "WHERE ALL(r IN relationships(p) WHERE r.community_id IN $community_ids)";
    params.community_ids = communityIds;
  }

  const cypher = `MATCH (a), (b)
WHERE a.canonical_id IN $entity_ids
  AND b.canonical_id IN $entity_ids
  AND a <> b
MATCH p = shortestPath((a)-[*1..${maxDepth}]-(b))
${communityFilter}
RETURN p
LIMIT ${limit}`;

  const results = await neo.executeCypherQuery(cypher, params, limit);
  const filepath = await md.writeQueryResults(strategyName, cypher, results);
  return { filepath, resultCount: results.length };
}

/**
 * Run broad community exploration by querying all relationships in the community.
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
  const filepath = await md.writeQueryResults(strategyName, cypher, results);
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
    spec.parameters ?? {},
    name,
    requestId
  );
}

function dispatchFindPaths(spec: { [key: string]: any }, name: string, requestId?: string): Promise<ExecResult> {
  return executePath(
    spec.entity_ids ?? [],
    spec.community_ids ?? [],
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

const TOOL_MAP: Record<string, DispatchFn> = {
  // New spec vocabulary
  graph_hop: dispatchGraphHop,
  find_paths: dispatchFindPaths,
  community_explore: dispatchCommunityExplore,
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
   *   New:    {tool: "graph_hop", entity_ids: [...], parameters: {...}}
   *   Legacy: {approach: "expansion", canonicalIds: {entities: [...]}, ...}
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