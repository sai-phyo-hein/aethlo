/**
 * Worker agent for multi-agent reasoning system.
 *
 * Takes query strategies from the orchestrator and executes them directly on
 * Neo4j without any LLM round-trips — approach type determines which tool runs.
 */

import { _getManager as _getNeo4jManager } from "./tools/neo4j-tools";
import { MarkdownToolsManager } from "./tools/markdown-tools";

type QueryParams = { [key: string]: any };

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
): Promise<string> {
  const neo = _getNeo4jManager();
  const md = getMarkdownManager(requestId);

  const depth = parameters.depth ?? 1;
  const limit = parameters.limit ?? 50;
  const relTypes = parameters.relationship_types || null;

  // Build expansion query
  const relFilter = relTypes ? `:${relTypes.join(":")}` : "";
  const params: QueryParams = { entity_ids: entityIds };

  let cypher: string;

  if (depth === 1) {
    // Single-hop expansion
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
    // Multi-hop expansion (depth > 1)
    const pattern = `path = (start)-[r${relFilter}*1..${depth}]-(connected)`;
    const returnClause = "RETURN path, relationships(path) AS rels";

    // For multi-hop, need to check ALL relationships in the path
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
  return filepath;
}

/**
 * Run direct triple lookup by canonical IDs and save results.
 */
async function executeDirect(
  entityIds: string[],
  predicateIds: string[],
  communityIds: string[],
  parameters: { [key: string]: any },
  strategyName: string,
  requestId?: string
): Promise<string> {
  const neo = _getNeo4jManager();
  const md = getMarkdownManager(requestId);

  const limit = parameters.limit ?? 50;

  const conditions: string[] = [];
  const params: QueryParams = {};

  if (entityIds && entityIds.length > 0) {
    conditions.push("(subject.canonical_id IN $entity_ids OR object.canonical_id IN $entity_ids)");
    params.entity_ids = entityIds;
  }
  if (predicateIds && predicateIds.length > 0) {
    conditions.push("r.canonical_id IN $predicate_ids");
    params.predicate_ids = predicateIds;
  }
  if (communityIds && communityIds.length > 0) {
    conditions.push("r.community_id IN $community_ids");
    params.community_ids = communityIds;
  }

  const where = conditions.length > 0 ? conditions.join(" AND ") : "true";

  const cypher = `MATCH (subject)-[r]->(object)
WHERE ${where}
RETURN subject, r, object, r.community_id AS community_id
LIMIT ${limit}`;

  const results = await neo.executeCypherQuery(cypher, params, limit);
  const filepath = await md.writeQueryResults(strategyName, cypher, results);
  return filepath;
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
): Promise<string> {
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
  return filepath;
}

/**
 * Run broad community exploration by querying all relationships in the community.
 */
async function executeCommunityExploration(
  communityIds: string[],
  parameters: { [key: string]: any },
  strategyName: string,
  requestId?: string
): Promise<string> {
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
  return filepath;
}

/**
 * Worker agent that executes a single query strategy directly — no LLM round-trips.
 */
export class WorkerAgent {
  /**
   * Execute a query strategy by dispatching on approach type.
   *
   * @param strategy - Strategy dictionary from orchestrator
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
    const approach = strategy.approach ?? "direct";
    const canonicalIds = strategy.canonicalIds ?? strategy.canonical_ids ?? {};
    const entityIds: string[] = canonicalIds.entities ?? [];
    const predicateIds: string[] = canonicalIds.predicates ?? [];
    const communityIds: string[] = strategy.communityIds ?? strategy.community_ids ?? [];
    const parameters: { [key: string]: any } = strategy.parameters ?? {};

    try {
      let filepath: string;

      if (approach === "expansion") {
        filepath = await executeExpansion(entityIds, communityIds, parameters, name, requestId);
      } else if (approach === "path") {
        filepath = await executePath(entityIds, communityIds, parameters, name, requestId);
      } else if (approach === "community_exploration") {
        filepath = await executeCommunityExploration(communityIds, parameters, name, requestId);
      } else {
        // "direct" and anything else
        filepath = await executeDirect(entityIds, predicateIds, communityIds, parameters, name, requestId);
      }

      return {
        strategyName: name,
        status: "success",
        markdownFile: filepath,
        output: `Results written to: ${filepath}`,
      };
    } catch (error) {
      return {
        strategyName: name,
        status: "error",
        error: String(error),
        markdownFile: null,
        output: `Error: ${error}`,
      };
    }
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
