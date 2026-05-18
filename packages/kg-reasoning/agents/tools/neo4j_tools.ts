/**
 * Neo4j tools for multi-agent reasoning system.
 *
 * Provides LangChain tools for executing Cypher queries and expanding graph patterns
 * on Neo4j knowledge graphs.
 */

import { tool } from "@langchain/core/tools";
import neo4j, { Driver, Session } from "neo4j-driver";
import { z } from "zod";
import { MarkdownToolsManager } from "./markdown_tools";

type QueryResult = { [key: string]: any };
type QueryParams = { [key: string]: any };

/**
 * Manager for Neo4j tools with shared driver and utilities.
 */
class Neo4jToolsManager {
  private driver: Driver;
  private neo4jUri: string;
  private neo4jUser: string;
  private neo4jPassword: string;

  /**
   * Initialize Neo4j tools manager.
   *
   * @param neo4jUri - Neo4j server URI
   * @param neo4jUser - Neo4j username
   * @param neo4jPassword - Neo4j password
   */
  constructor(
    neo4jUri?: string,
    neo4jUser?: string,
    neo4jPassword?: string
  ) {
    this.neo4jUri =
      neo4jUri ||
      process.env.NEO4J_URI ||
      "bolt://localhost:7687";
    this.neo4jUser =
      neo4jUser ||
      process.env.NEO4J_USER ||
      process.env.NEO4J_USERNAME ||
      "neo4j";
    this.neo4jPassword =
      neo4jPassword || process.env.NEO4J_PASSWORD || "password";

    // Initialize driver
    this.driver = neo4j.driver(this.neo4jUri, neo4j.auth.basic(this.neo4jUser, this.neo4jPassword));
  }

  /**
   * Close Neo4j driver.
   */
  async close(): Promise<void> {
    await this.driver.close();
  }

  /**
   * Serialize Neo4j value to JSON-serializable format.
   *
   * @param value - Value to serialize
   * @returns JSON-serializable value
   */
  private _serializeValue(value: any): any {
    // Check for Neo4j types using type checking
    if (value === null || value === undefined) {
      return value;
    }

    // Handle Node
    if (value.constructor.name === "Node" || (value.identity !== undefined && value.labels !== undefined)) {
      return {
        type: "node",
        id: value.identity ? value.identity.toNumber() : value.id,
        labels: value.labels || [],
        properties: this._serializeObject(value.properties || {}),
      };
    }

    // Handle Relationship
    if (value.constructor.name === "Relationship" || (value.identity !== undefined && value.type !== undefined && value.start !== undefined)) {
      return {
        type: "relationship",
        id: value.identity ? value.identity.toNumber() : value.id,
        type_name: value.type,
        start_node: value.start ? value.start.toNumber() : value.start_node,
        end_node: value.end ? value.end.toNumber() : value.end_node,
        properties: this._serializeObject(value.properties || {}),
      };
    }

    // Handle Path
    if (value.constructor.name === "Path" || (value.segments !== undefined && Array.isArray(value.segments))) {
      return {
        type: "path",
        nodes: (value.segments?.map((seg: any) => this._serializeValue(seg.start)) || []).concat(
          value.segments && value.segments.length > 0 ? this._serializeValue(value.segments[value.segments.length - 1].end) : []
        ),
        relationships: value.segments?.map((seg: any) => this._serializeValue(seg.relationship)) || [],
      };
    }

    // Handle temporal types
    if (value.year !== undefined && value.month !== undefined && value.day !== undefined) {
      // Date-like object
      return value.toString ? value.toString() : value;
    }

    if (value.hour !== undefined && value.minute !== undefined) {
      // Time-like object
      return value.toString ? value.toString() : value;
    }

    // Handle arrays
    if (Array.isArray(value)) {
      return value.map((item) => this._serializeValue(item));
    }

    // Handle objects
    if (typeof value === "object" && value !== null) {
      return this._serializeObject(value);
    }

    return value;
  }

  /**
   * Serialize object properties.
   */
  private _serializeObject(obj: QueryParams): QueryParams {
    const result: QueryParams = {};
    for (const [key, val] of Object.entries(obj)) {
      result[key] = this._serializeValue(val);
    }
    return result;
  }

  /**
   * Execute a Cypher query on Neo4j.
   *
   * @param cypherQuery - Cypher query string
   * @param parameters - Query parameters
   * @param limit - Maximum number of results to return
   * @returns List of query results as objects
   */
  async executeCypherQuery(
    cypherQuery: string,
    parameters: QueryParams = {},
    limit: number = 100
  ): Promise<QueryResult[]> {
    let query = cypherQuery;

    // Add limit if not in query
    if (!query.toUpperCase().includes("LIMIT")) {
      query = `${query} LIMIT ${limit}`;
    }

    const results: QueryResult[] = [];

    try {
      const session: Session = this.driver.session();
      try {
        const result = await session.run(query, parameters);

        for (const record of result.records) {
          const recordDict: QueryResult = {};
          for (const key of record.keys) {
            const value = record.get(key);
            recordDict[key as string] = this._serializeValue(value);
          }
          results.push(recordDict);
        }

        return results;
      } finally {
        await session.close();
      }
    } catch (error) {
      console.error("Error executing Cypher query:", error);
      return [{ error: String(error), query: cypherQuery }];
    }
  }

  /**
   * Expand graph from entities to find connected nodes and relationships.
   *
   * @param entityIds - List of entity canonical IDs to start from
   * @param relationshipTypes - Optional list of relationship types to filter
   * @param communityId - Optional community ID to filter results
   * @param depth - Depth of graph expansion (default: 1)
   * @param limit - Maximum number of results to return
   * @returns List of expanded graph results
   */
  async expandGraphQuery(
    entityIds: string[],
    relationshipTypes?: string[],
    communityId?: string,
    depth: number = 1,
    limit: number = 50
  ): Promise<QueryResult[]> {
    if (entityIds.length === 0) {
      return [];
    }

    // Build Cypher query for graph expansion
    const cypherParts: string[] = [];

    // Match starting entities
    cypherParts.push("MATCH (start) WHERE start.canonical_id IN $entity_ids");

    // Build pattern for expansion
    let relFilter = "";
    if (relationshipTypes && relationshipTypes.length > 0) {
      relFilter = `:${relationshipTypes.join(":")}`;
    }

    if (depth === 1) {
      cypherParts.push(`MATCH (start)-[r${relFilter}]-(connected)`);
    } else {
      cypherParts.push(`MATCH path = (start)-[r${relFilter}*1..${depth}]-(connected)`);
    }

    // Add community filter if specified
    if (communityId) {
      cypherParts.push("WHERE r.community_id = $community_id");
    }

    // Return results
    if (depth === 1) {
      cypherParts.push(
        "RETURN start, r, connected, " +
          "r.community_id as community_id " +
          `LIMIT ${limit}`
      );
    } else {
      cypherParts.push(
        "RETURN path, " +
          "relationships(path) as rels " +
          `LIMIT ${limit}`
      );
    }

    const cypherQuery = cypherParts.join("\n");

    const parameters: QueryParams = { entity_ids: entityIds };
    if (communityId) {
      parameters.community_id = communityId;
    }

    return this.executeCypherQuery(cypherQuery, parameters, limit);
  }

  /**
   * Query graph using canonical IDs for subjects, predicates, and objects.
   *
   * @param subjectIds - Optional list of subject canonical IDs
   * @param predicateIds - Optional list of predicate canonical IDs
   * @param objectIds - Optional list of object canonical IDs
   * @param communityId - Optional community ID to filter
   * @param limit - Maximum number of results
   * @returns List of matching triples
   */
  async queryByCanonicalIds(
    subjectIds?: string[],
    predicateIds?: string[],
    objectIds?: string[],
    communityId?: string,
    limit: number = 50
  ): Promise<QueryResult[]> {
    const conditions: string[] = [];
    const parameters: QueryParams = {};

    // Build WHERE clause
    if (subjectIds && subjectIds.length > 0) {
      conditions.push("subject.canonical_id IN $subject_ids");
      parameters.subject_ids = subjectIds;
    }

    if (objectIds && objectIds.length > 0) {
      conditions.push("object.canonical_id IN $object_ids");
      parameters.object_ids = objectIds;
    }

    if (predicateIds && predicateIds.length > 0) {
      conditions.push("r.canonical_id IN $predicate_ids");
      parameters.predicate_ids = predicateIds;
    }

    if (communityId) {
      conditions.push("r.community_id = $community_id");
      parameters.community_id = communityId;
    }

    const whereClause = conditions.length > 0 ? conditions.join(" AND ") : "true";

    const cypherQuery = `
        MATCH (subject)-[r]->(object)
        WHERE ${whereClause}
        RETURN subject, r, object, r.community_id as community_id
        LIMIT ${limit}
        `;

    return this.executeCypherQuery(cypherQuery, parameters, limit);
  }
}

// Global manager instance
let _manager: Neo4jToolsManager | null = null;

/**
 * Get or create global Neo4jToolsManager instance.
 */
function _getManager(): Neo4jToolsManager {
  if (_manager === null) {
    _manager = new Neo4jToolsManager();
  }
  return _manager;
}

/**
 * Get markdown manager instance for a specific request.
 * Uses /tmp for Lambda function compatibility.
 */
function _getMarkdownManager(requestId?: string): MarkdownToolsManager {
  const basePath = requestId ? `/tmp/${requestId}/query_results` : "/tmp/query_results";
  return new MarkdownToolsManager(basePath);
}

/**
 * Execute a Cypher query on the Neo4j knowledge graph.
 *
 * Use this tool to run custom Cypher queries to retrieve information from the graph.
 * The query results are automatically serialized to JSON format.
 */
export const executeCypherQueryTool = tool(
  async (input: { cypher_query: string; parameters?: string }): Promise<string> => {
    const manager = _getManager();

    // Parse parameters
    let params: QueryParams = {};
    if (input.parameters) {
      try {
        params = JSON.parse(input.parameters);
      } catch (error) {
        params = {};
      }
    }

    const results = await manager.executeCypherQuery(input.cypher_query, params);
    return JSON.stringify(results, null, 2);
  },
  {
    name: "execute_cypher_query",
    description:
      "Execute a Cypher query on the Neo4j knowledge graph. Use this tool to run custom Cypher queries to retrieve information from the graph. The query results are automatically serialized to JSON format.",
    schema: z.object({
      cypher_query: z.string().describe("The Cypher query string to execute"),
      parameters: z.string().optional().describe('JSON string of query parameters (default: "{}")'),
    }),
  }
);

/**
 * Expand graph from entities to discover connected nodes and relationships.
 *
 * Use this tool to explore the graph starting from known entities. It will find
 * all connected nodes within the specified depth and optionally filter by
 * relationship types and community ID.
 */
export const expandGraphQueryTool = tool(
  async (input: {
    entity_ids: string;
    relationship_types?: string;
    community_id?: string;
    depth?: number;
    limit?: number;
  }): Promise<string> => {
    const manager = _getManager();

    // Parse inputs
    const ids = input.entity_ids
      .split(",")
      .map((eid) => eid.trim())
      .filter((eid) => eid.length > 0);
    const relTypes = input.relationship_types
      ? input.relationship_types
          .split(",")
          .map((rt) => rt.trim())
          .filter((rt) => rt.length > 0)
      : undefined;
    const commId = input.community_id || undefined;
    const depth = input.depth || 1;
    const limit = input.limit || 50;

    const results = await manager.expandGraphQuery(ids, relTypes, commId, depth, limit);
    return JSON.stringify(results, null, 2);
  },
  {
    name: "expand_graph_query",
    description:
      "Expand graph from entities to discover connected nodes and relationships. Use this tool to explore the graph starting from known entities. It will find all connected nodes within the specified depth and optionally filter by relationship types and community ID.",
    schema: z.object({
      entity_ids: z.string().describe("Comma-separated list of entity canonical IDs to start from"),
      relationship_types: z.string().optional().describe("Comma-separated relationship types to filter (empty for all)"),
      community_id: z.string().optional().describe("Community ID to filter results (empty for all communities)"),
      depth: z.number().optional().describe("Depth of graph expansion, 1-3 (default: 1)"),
      limit: z.number().optional().describe("Maximum number of results to return (default: 50)"),
    }),
  }
);

/**
 * Query graph using canonical IDs from Qdrant registries.
 *
 * Use this tool to find triples matching specific subjects, predicates, and objects
 * by their canonical IDs. This is the most precise way to query the graph after
 * getting canonical IDs from Qdrant.
 */
export const queryByCanonicalIdsTool = tool(
  async (input: {
    subject_ids?: string;
    predicate_ids?: string;
    object_ids?: string;
    community_id?: string;
    limit?: number;
  }): Promise<string> => {
    const manager = _getManager();

    // Parse inputs
    const subjIds = input.subject_ids
      ? input.subject_ids
          .split(",")
          .map((sid) => sid.trim())
          .filter((sid) => sid.length > 0)
      : undefined;
    const predIds = input.predicate_ids
      ? input.predicate_ids
          .split(",")
          .map((pid) => pid.trim())
          .filter((pid) => pid.length > 0)
      : undefined;
    const objIds = input.object_ids
      ? input.object_ids
          .split(",")
          .map((oid) => oid.trim())
          .filter((oid) => oid.length > 0)
      : undefined;
    const commId = input.community_id || undefined;
    const limit = input.limit || 50;

    const results = await manager.queryByCanonicalIds(subjIds, predIds, objIds, commId, limit);
    return JSON.stringify(results, null, 2);
  },
  {
    name: "query_by_canonical_ids",
    description:
      "Query graph using canonical IDs from Qdrant registries. Use this tool to find triples matching specific subjects, predicates, and objects by their canonical IDs. This is the most precise way to query the graph after getting canonical IDs from Qdrant.",
    schema: z.object({
      subject_ids: z.string().optional().describe("Comma-separated subject canonical IDs (empty for any)"),
      predicate_ids: z.string().optional().describe("Comma-separated predicate canonical IDs (empty for any)"),
      object_ids: z.string().optional().describe("Comma-separated object canonical IDs (empty for any)"),
      community_id: z.string().optional().describe("Community ID to filter results (empty for all communities)"),
      limit: z.number().optional().describe("Maximum number of results to return (default: 50)"),
    }),
  }
);

/**
 * Execute a Cypher query and immediately save results to a markdown file.
 *
 * Use this combined tool instead of calling execute_cypher_query and
 * write_query_results separately. It avoids passing large JSON blobs between
 * tool calls, which can cause parse errors.
 */
export const executeAndSaveQueryTool = tool(
  async (input: {
    cypher_query: string;
    strategy_name: string;
    request_id?: string;
    parameters?: string;
  }): Promise<string> => {
    const manager = _getManager();
    const markdownManager = _getMarkdownManager(input.request_id);

    // Parse parameters
    let params: QueryParams = {};
    if (input.parameters) {
      try {
        params = JSON.parse(input.parameters);
      } catch (error) {
        params = {};
      }
    }

    const results = await manager.executeCypherQuery(input.cypher_query, params);

    // Save results to markdown file
    try {
      const filepath = await markdownManager.writeQueryResults(
        input.strategy_name,
        input.cypher_query,
        results,
        { parameters: params, request_id: input.request_id }
      );
      return `Query executed successfully. ${results.length} records saved to: ${filepath}`;
    } catch (error) {
      // If markdown saving fails, still return the results count
      return `Query executed successfully with ${results.length} records, but failed to save to markdown: ${error}`;
    }
  },
  {
    name: "execute_and_save_query",
    description:
      "Execute a Cypher query and immediately save results to a markdown file. Use this combined tool instead of calling execute_cypher_query and write_query_results separately. It avoids passing large JSON blobs between tool calls, which can cause parse errors.",
    schema: z.object({
      cypher_query: z.string().describe("The Cypher query string to execute"),
      strategy_name: z.string().describe("Name describing the query strategy (used in the filename)"),
      request_id: z.string().optional().describe("Request ID to organize results by request"),
      parameters: z.string().optional().describe('JSON string of query parameters (default: "{}")'),
    }),
  }
);

/**
 * Get the most connected nodes in the knowledge graph by relationship count.
 *
 * Use this tool as a fallback when no canonical entities or predicates were found
 * for the user's query. The top connected nodes act as high-value entry points
 * for building exploratory query strategies.
 */
export const getTopConnectedNodesTool = tool(
  async (input: { limit?: number }): Promise<string> => {
    const manager = _getManager();
    const limit = input.limit || 20;

    const cypherQuery = `
    MATCH (n)
    OPTIONAL MATCH (n)-[r]-()
    WITH n, count(r) AS degree
    ORDER BY degree DESC
    LIMIT ${limit}
    RETURN
        n.canonical_id   AS canonical_id,
        n.name           AS name,
        labels(n)        AS labels,
        degree
    `;

    const results = await manager.executeCypherQuery(cypherQuery, {}, limit);
    return JSON.stringify(results, null, 2);
  },
  {
    name: "get_top_connected_nodes",
    description:
      "Get the most connected nodes in the knowledge graph by relationship count. Use this tool as a fallback when no canonical entities or predicates were found for the user's query. The top connected nodes act as high-value entry points for building exploratory query strategies.",
    schema: z.object({
      limit: z.number().optional().describe("Number of top nodes to return (default: 20)"),
    }),
  }
);

/**
 * Get all unique community IDs from relationship properties in Neo4j.
 *
 * Use this tool to discover what communities exist in the knowledge graph.
 * Community IDs are stored in relationship properties and can be used to
 * filter queries to specific communities.
 */
export const getCommunitiesFromRelationshipsTool = tool(
  async (): Promise<string> => {
    const manager = _getManager();

    const cypherQuery = `
    MATCH ()-[r]->()
    WHERE r.community_id IS NOT NULL
    RETURN DISTINCT r.community_id AS community_id
    ORDER BY community_id
    `;

    const results = await manager.executeCypherQuery(cypherQuery, {}, 1000);

    // Extract just the community_id strings
    const communityIds = results
      .map((r) => r.community_id)
      .filter((id) => id !== undefined && id !== null);

    return JSON.stringify(communityIds, null, 2);
  },
  {
    name: "get_community_ids_from_relationships",
    description:
      "Get all unique community IDs from relationship properties in Neo4j. Use this tool to discover what communities exist in the knowledge graph. Community IDs are stored in relationship properties and can be used to filter queries to specific communities.",
    schema: z.object({}),
  }
);

/**
 * Export manager class for direct usage if needed
 */
export { Neo4jToolsManager, _getManager };
