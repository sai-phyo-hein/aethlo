/**
 * Tests for WorkerAgent
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WorkerAgent, executeStrategyParallel } from "./worker";

// Mock Neo4j manager
const mockExecuteCypherQuery = vi.fn();
const mockNeo4jManager = {
  executeCypherQuery: mockExecuteCypherQuery,
};

// Mock Markdown manager
const mockWriteQueryResults = vi.fn();
const mockMarkdownManager = {
  writeQueryResults: mockWriteQueryResults,
};

// Mock the dependencies
vi.mock("./tools/neo4j-tools", () => ({
  _getManager: vi.fn(() => mockNeo4jManager),
}));

vi.mock("./tools/markdown-tools", () => ({
  MarkdownToolsManager: vi.fn(() => mockMarkdownManager),
}));

describe("WorkerAgent", () => {
  let worker: WorkerAgent;

  beforeEach(() => {
    worker = new WorkerAgent();
    vi.clearAllMocks();
    
    // Default mock implementations
    mockExecuteCypherQuery.mockResolvedValue([
      {
        subject: { canonical_id: "entity-1", name: "Entity 1" },
        r: { canonical_id: "rel-1", type: "RELATES_TO" },
        object: { canonical_id: "entity-2", name: "Entity 2" },
        community_id: "community-1",
      },
    ]);
    
    mockWriteQueryResults.mockResolvedValue("/tmp/test-request/query_results/strategy_name.md");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("executeStrategy - direct approach", () => {
    it("should execute direct query with entity IDs", async () => {
      const strategy = {
        name: "direct_entity_query",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1", "entity-2"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy, "test query", "request-123");

      expect(result.status).toBe("success");
      expect(result.strategyName).toBe("direct_entity_query");
      expect(result.markdownFile).toBe("/tmp/test-request/query_results/strategy_name.md");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("MATCH (subject)-[r]->(object)"),
        expect.objectContaining({
          entity_ids: ["entity-1", "entity-2"],
        }),
        50
      );
    });

    it("should execute direct query with predicate IDs", async () => {
      const strategy = {
        name: "predicate_query",
        approach: "direct",
        canonical_ids: {
          entities: [],
          predicates: ["pred-1", "pred-2"],
        },
        community_ids: [],
        parameters: { limit: 30 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("r.canonical_id IN $predicate_ids"),
        expect.objectContaining({
          predicate_ids: ["pred-1", "pred-2"],
        }),
        30
      );
    });

    it("should execute direct query with community filtering", async () => {
      const strategy = {
        name: "community_filtered",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: ["community-1", "community-2"],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("r.community_id IN $community_ids"),
        expect.objectContaining({
          entity_ids: ["entity-1"],
          community_ids: ["community-1", "community-2"],
        }),
        50
      );
    });

    it("should execute direct query with combined filters", async () => {
      const strategy = {
        name: "combined_query",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: ["pred-1"],
        },
        community_ids: ["community-1"],
        parameters: { limit: 25 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      const cypherCall = mockExecuteCypherQuery.mock.calls[0];
      expect(cypherCall[0]).toContain("subject.canonical_id IN $entity_ids OR object.canonical_id IN $entity_ids");
      expect(cypherCall[0]).toContain("r.canonical_id IN $predicate_ids");
      expect(cypherCall[0]).toContain("r.community_id IN $community_ids");
      expect(cypherCall[1]).toEqual({
        entity_ids: ["entity-1"],
        predicate_ids: ["pred-1"],
        community_ids: ["community-1"],
      });
    });
  });

  describe("executeStrategy - expansion approach", () => {
    it("should execute single-hop expansion", async () => {
      const strategy = {
        name: "expansion_1hop",
        approach: "expansion",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { depth: 1, limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("(start)-[r]-(connected)"),
        expect.objectContaining({
          entity_ids: ["entity-1"],
        }),
        50
      );
    });

    it("should execute multi-hop expansion", async () => {
      const strategy = {
        name: "expansion_2hop",
        approach: "expansion",
        canonical_ids: {
          entities: ["entity-1", "entity-2"],
          predicates: [],
        },
        community_ids: [],
        parameters: { depth: 2, limit: 30 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      const cypherCall = mockExecuteCypherQuery.mock.calls[0];
      expect(cypherCall[0]).toContain("*1..2");
      expect(cypherCall[1]).toEqual({
        entity_ids: ["entity-1", "entity-2"],
      });
    });

    it("should execute expansion with community filtering", async () => {
      const strategy = {
        name: "expansion_filtered",
        approach: "expansion",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: ["community-1"],
        parameters: { depth: 1, limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("r.community_id IN $community_ids"),
        expect.objectContaining({
          entity_ids: ["entity-1"],
          community_ids: ["community-1"],
        }),
        50
      );
    });

    it("should execute expansion with relationship type filtering", async () => {
      const strategy = {
        name: "expansion_typed",
        approach: "expansion",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { 
          depth: 1, 
          limit: 50,
          relationship_types: ["KNOWS", "WORKS_WITH"],
        },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      const cypherCall = mockExecuteCypherQuery.mock.calls[0];
      expect(cypherCall[0]).toContain(":KNOWS:WORKS_WITH");
    });

    it("should use default depth of 1 if not specified", async () => {
      const strategy = {
        name: "expansion_default",
        approach: "expansion",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      const cypherCall = mockExecuteCypherQuery.mock.calls[0];
      // Single-hop pattern
      expect(cypherCall[0]).toContain("(start)-[r]-(connected)");
      expect(cypherCall[0]).not.toContain("*1..");
    });
  });

  describe("executeStrategy - path approach", () => {
    it("should execute shortest path query", async () => {
      const strategy = {
        name: "path_query",
        approach: "path",
        canonical_ids: {
          entities: ["entity-1", "entity-2"],
          predicates: [],
        },
        community_ids: [],
        parameters: { depth: 3, limit: 20 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("shortestPath"),
        expect.objectContaining({
          entity_ids: ["entity-1", "entity-2"],
        }),
        20
      );
      const cypherCall = mockExecuteCypherQuery.mock.calls[0];
      expect(cypherCall[0]).toContain("*1..3");
    });

    it("should execute path query with community filtering", async () => {
      const strategy = {
        name: "path_filtered",
        approach: "path",
        canonical_ids: {
          entities: ["entity-1", "entity-2", "entity-3"],
          predicates: [],
        },
        community_ids: ["community-1"],
        parameters: { depth: 4, limit: 15 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("ALL(r IN relationships(p) WHERE r.community_id IN $community_ids)"),
        expect.objectContaining({
          entity_ids: ["entity-1", "entity-2", "entity-3"],
          community_ids: ["community-1"],
        }),
        15
      );
    });

    it("should use default parameters if not specified", async () => {
      const strategy = {
        name: "path_defaults",
        approach: "path",
        canonical_ids: {
          entities: ["entity-1", "entity-2"],
          predicates: [],
        },
        community_ids: [],
        parameters: {},
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      const cypherCall = mockExecuteCypherQuery.mock.calls[0];
      // Default depth is 3
      expect(cypherCall[0]).toContain("*1..3");
      // Default limit is 20
      expect(cypherCall[2]).toBe(20);
    });
  });

  describe("executeStrategy - community_exploration approach", () => {
    it("should execute community exploration query", async () => {
      const strategy = {
        name: "community_explore",
        approach: "community_exploration",
        canonical_ids: {
          entities: [],
          predicates: [],
        },
        community_ids: ["community-1", "community-2"],
        parameters: { limit: 100 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("WHERE r.community_id IN $community_ids"),
        expect.objectContaining({
          community_ids: ["community-1", "community-2"],
        }),
        100
      );
    });

    it("should use default limit if not specified", async () => {
      const strategy = {
        name: "community_explore_default",
        approach: "community_exploration",
        canonical_ids: {
          entities: [],
          predicates: [],
        },
        community_ids: ["community-1"],
        parameters: {},
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery.mock.calls[0][2]).toBe(100);
    });
  });

  describe("executeStrategy - error handling", () => {
    it("should handle Neo4j query errors", async () => {
      mockExecuteCypherQuery.mockRejectedValueOnce(new Error("Neo4j connection failed"));

      const strategy = {
        name: "failing_query",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("error");
      expect(result.strategyName).toBe("failing_query");
      expect(result.error).toContain("Neo4j connection failed");
      expect(result.markdownFile).toBeNull();
    });

    it("should handle markdown write errors", async () => {
      mockWriteQueryResults.mockRejectedValueOnce(new Error("File system error"));

      const strategy = {
        name: "write_error",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("error");
      expect(result.error).toContain("File system error");
    });

    it("should handle missing strategy name", async () => {
      const strategy = {
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(result.strategyName).toBe("unnamed");
    });

    it("should handle missing canonical_ids", async () => {
      const strategy = {
        name: "minimal_strategy",
        approach: "direct",
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      // Should execute with empty arrays
      expect(mockExecuteCypherQuery).toHaveBeenCalled();
    });
  });

  describe("executeStrategy - key normalization", () => {
    it("should handle snake_case canonical_ids", async () => {
      const strategy = {
        name: "snake_case_test",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          entity_ids: ["entity-1"],
        }),
        50
      );
    });

    it("should handle camelCase canonicalIds", async () => {
      const strategy = {
        name: "camel_case_test",
        approach: "direct",
        canonicalIds: {
          entities: ["entity-1"],
          predicates: [],
        },
        communityIds: ["community-1"],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          entity_ids: ["entity-1"],
          community_ids: ["community-1"],
        }),
        50
      );
    });
  });

  describe("executeStrategy - markdown file generation", () => {
    it("should pass strategy name to markdown writer", async () => {
      const strategy = {
        name: "test_strategy_name",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      await worker.executeStrategy(strategy);

      expect(mockWriteQueryResults).toHaveBeenCalledWith(
        "test_strategy_name",
        expect.any(String),
        expect.any(Array)
      );
    });

    it("should pass cypher query to markdown writer", async () => {
      const strategy = {
        name: "cypher_test",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      await worker.executeStrategy(strategy);

      expect(mockWriteQueryResults).toHaveBeenCalledWith(
        "cypher_test",
        expect.stringContaining("MATCH (subject)-[r]->(object)"),
        expect.any(Array)
      );
    });

    it("should use request ID for file isolation", async () => {
      const { MarkdownToolsManager } = await import("./tools/markdown-tools");

      const strategy = {
        name: "isolated_test",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      await worker.executeStrategy(strategy, "user query", "request-abc-123");

      // Verify MarkdownToolsManager was instantiated with request-specific path
      expect(MarkdownToolsManager).toHaveBeenCalledWith("/tmp/request-abc-123/query_results");
    });

    it("should use default tmp path when no request ID", async () => {
      const { MarkdownToolsManager } = await import("./tools/markdown-tools");
      vi.clearAllMocks();

      const strategy = {
        name: "no_request_id",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      await worker.executeStrategy(strategy);

      expect(MarkdownToolsManager).toHaveBeenCalledWith("/tmp/query_results");
    });
  });

  describe("executeStrategyParallel helper", () => {
    it("should execute strategy through helper function", async () => {
      const strategy = {
        name: "parallel_test",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await executeStrategyParallel(strategy, "test query", "gpt-4", "request-xyz");

      expect(result.status).toBe("success");
      expect(result.strategyName).toBe("parallel_test");
    });

    it("should ignore llmModel parameter", async () => {
      const strategy = {
        name: "model_ignored",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await executeStrategyParallel(strategy, "query", "some-model-name");

      expect(result.status).toBe("success");
      // Should work regardless of model parameter
    });
  });

  describe("edge cases and defaults", () => {
    it("should handle empty entity and predicate arrays", async () => {
      const strategy = {
        name: "empty_arrays",
        approach: "direct",
        canonical_ids: {
          entities: [],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      // Should generate query with "WHERE true"
      const cypherCall = mockExecuteCypherQuery.mock.calls[0];
      expect(cypherCall[0]).toContain("WHERE true");
    });

    it("should handle missing parameters object", async () => {
      const strategy = {
        name: "no_params",
        approach: "direct",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      // Should use default limit of 50
      expect(mockExecuteCypherQuery.mock.calls[0][2]).toBe(50);
    });

    it("should handle unknown approach as direct", async () => {
      const strategy = {
        name: "unknown_approach",
        approach: "some_unknown_type",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      // Should fall back to direct approach
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("MATCH (subject)-[r]->(object)"),
        expect.any(Object),
        50
      );
    });

    it("should handle missing approach as direct", async () => {
      const strategy = {
        name: "no_approach",
        canonical_ids: {
          entities: ["entity-1"],
          predicates: [],
        },
        community_ids: [],
        parameters: { limit: 50 },
      };

      const result = await worker.executeStrategy(strategy);

      expect(result.status).toBe("success");
      // Should default to direct approach
      expect(mockExecuteCypherQuery).toHaveBeenCalledWith(
        expect.stringContaining("MATCH (subject)-[r]->(object)"),
        expect.any(Object),
        50
      );
    });
  });
});
