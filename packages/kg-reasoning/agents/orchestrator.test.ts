/**
 * Tests for OrchestratorAgent
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { OrchestratorAgent } from "./orchestrator";
import { HumanMessage, AIMessage } from "@langchain/core/messages";

// Mock the dependencies
vi.mock("../utils/model-setup", () => ({
  getReasoningLLM: vi.fn().mockResolvedValue({
    invoke: vi.fn(),
  }),
}));

vi.mock("./tools/qdrant-tools", () => ({
  getCanonicalEntities: vi.fn(),
  getCanonicalPredicates: vi.fn(),
  getCommunityMetadata: vi.fn(),
  getLabelsByGroup: vi.fn(),
  getEntitiesByLabels: vi.fn(),
  getAllCommunityIds: vi.fn(),
}));

vi.mock("langchain", () => ({
  createAgent: vi.fn().mockReturnValue({
    invoke: vi.fn(),
  }),
}));

describe("OrchestratorAgent", () => {
  let orchestrator: OrchestratorAgent;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should create an instance with default parameters", () => {
      orchestrator = new OrchestratorAgent();

      expect(orchestrator.llmProvider).toBe("openai");
      expect(orchestrator.llmModel).toBe("gpt-4");
      expect(orchestrator.temperature).toBe(0.1);
      expect(orchestrator.llm).toBeNull();
      expect(orchestrator.agent).toBeNull();
    });

    it("should create an instance with custom parameters", () => {
      orchestrator = new OrchestratorAgent("openrouter", "gpt-4o-mini", 0.5);

      expect(orchestrator.llmProvider).toBe("openrouter");
      expect(orchestrator.llmModel).toBe("gpt-4o-mini");
      expect(orchestrator.temperature).toBe(0.5);
    });
  });

  describe("initialize", () => {
    it("should initialize LLM and agent with tools", async () => {
      orchestrator = new OrchestratorAgent();
      
      await orchestrator.initialize();

      expect(orchestrator.llm).not.toBeNull();
      expect(orchestrator.agent).not.toBeNull();
      expect(orchestrator.tools).toHaveLength(6);
    });

    it("should throw error if initialization fails", async () => {
      const { getReasoningLLM } = await import("../utils/model-setup");
      vi.mocked(getReasoningLLM).mockRejectedValueOnce(new Error("LLM init failed"));

      orchestrator = new OrchestratorAgent();

      await expect(orchestrator.initialize()).rejects.toThrow("LLM init failed");
    });
  });

  describe("analyzeAndPlan", () => {
    beforeEach(async () => {
      orchestrator = new OrchestratorAgent();
    });

    it("should parse valid JSON response from agent", async () => {
      const mockPlan = {
        query_type: "general",
        entities_found: ["uuid-1", "uuid-2"],
        predicates_found: ["uuid-3"],
        communities_identified: [],
        strategies: [
          {
            name: "entity_direct_query",
            description: "Query direct connections",
            approach: "direct",
            canonical_ids: {
              entities: ["uuid-1", "uuid-2"],
              predicates: [],
            },
            community_ids: [],
            parameters: { limit: 50 },
          },
        ],
      };

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: `Here is the plan:\n\`\`\`json\n${JSON.stringify(mockPlan)}\n\`\`\``,
            }),
          ],
        }),
      };

      orchestrator.agent = mockAgent;
      orchestrator.llm = {} as any;

      const result = await orchestrator.analyzeAndPlan("What are the leaders in the community?");

      expect(result.strategies).toHaveLength(1);
      expect(result.strategies[0].name).toBe("entity_direct_query");
      expect(result.entitiesFound).toEqual(["uuid-1", "uuid-2"]);
      expect(result.userQuery).toBe("What are the leaders in the community?");
      expect(result.resolutionMethod).toBe("matched");
    });

    it("should handle responses without markdown code fences", async () => {
      const mockPlan = {
        query_type: "general",
        entities_found: ["uuid-1"],
        predicates_found: [],
        communities_identified: [],
        strategies: [
          {
            name: "test_strategy",
            description: "Test",
            approach: "direct",
            canonical_ids: { entities: ["uuid-1"], predicates: [] },
            community_ids: [],
            parameters: { limit: 50 },
          },
        ],
      };

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: JSON.stringify(mockPlan),
            }),
          ],
        }),
      };

      orchestrator.agent = mockAgent;
      orchestrator.llm = {} as any;

      const result = await orchestrator.analyzeAndPlan("Test query");

      expect(result.strategies).toHaveLength(1);
      expect(result.resolutionMethod).toBe("matched");
    });

    it("should auto-initialize if not already initialized", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: JSON.stringify({
                entities_found: [],
                predicates_found: [],
                communities_identified: [],
                strategies: [
                  {
                    name: "fallback",
                    description: "Fallback strategy",
                    approach: "direct",
                    canonical_ids: { entities: [], predicates: [] },
                    community_ids: [],
                    parameters: { limit: 50 },
                  },
                ],
              }),
            }),
          ],
        }),
      };

      const { createAgent } = await import("langchain");
      vi.mocked(createAgent).mockReturnValue(mockAgent as any);

      orchestrator = new OrchestratorAgent();
      
      const result = await orchestrator.analyzeAndPlan("Test query");

      expect(orchestrator.llm).not.toBeNull();
      expect(orchestrator.agent).not.toBeNull();
      expect(result.strategies).toBeDefined();
    });

    it("should limit strategies to maximum 5", async () => {
      const strategies = Array.from({ length: 10 }, (_, i) => ({
        name: `strategy_${i}`,
        description: `Strategy ${i}`,
        approach: "direct",
        canonical_ids: { entities: [], predicates: [] },
        community_ids: [],
        parameters: { limit: 50 },
      }));

      const mockPlan = {
        entities_found: [],
        predicates_found: [],
        communities_identified: [],
        strategies,
      };

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: JSON.stringify(mockPlan),
            }),
          ],
        }),
      };

      orchestrator.agent = mockAgent;
      orchestrator.llm = {} as any;

      const result = await orchestrator.analyzeAndPlan("Test query");

      expect(result.strategies).toHaveLength(5);
    });

    it("should include user query and raw output in result", async () => {
      const mockPlan = {
        entities_found: [],
        predicates_found: [],
        communities_identified: [],
        strategies: [
          {
            name: "test",
            description: "Test",
            approach: "direct",
            canonical_ids: { entities: [], predicates: [] },
            community_ids: [],
            parameters: { limit: 50 },
          },
        ],
      };

      const rawOutput = `Here is the plan: ${JSON.stringify(mockPlan)}`;

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: rawOutput,
            }),
          ],
        }),
      };

      orchestrator.agent = mockAgent;
      orchestrator.llm = {} as any;

      const result = await orchestrator.analyzeAndPlan("Find community leaders");

      expect(result.userQuery).toBe("Find community leaders");
      expect(result.rawOutput).toContain("Here is the plan");
    });

    it("should handle community-based queries", async () => {
      const mockPlan = {
        query_type: "broad_community",
        entities_found: ["entity-1"],
        predicates_found: [],
        communities_identified: ["หมู่ 1_village"],
        strategies: [
          {
            name: "community_exploration",
            description: "Explore all relationships in community",
            approach: "community_exploration",
            canonical_ids: { entities: [], predicates: [] },
            community_ids: ["หมู่ 1_village"],
            parameters: { limit: 100 },
          },
        ],
      };

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: JSON.stringify(mockPlan),
            }),
          ],
        }),
      };

      orchestrator.agent = mockAgent;
      orchestrator.llm = {} as any;

      const result = await orchestrator.analyzeAndPlan("What can we know about หมู่ 1?");

      expect(result.queryType).toBe("broad_community");
      expect(result.communitiesIdentified).toContain("หมู่ 1_village");
      expect(result.strategies[0].approach).toBe("community_exploration");
    });
  });

  describe("edge cases", () => {
    it("should handle empty strategy list gracefully", async () => {
      const mockPlan = {
        entities_found: [],
        predicates_found: [],
        communities_identified: [],
        strategies: [],
      };

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: JSON.stringify(mockPlan),
            }),
          ],
        }),
      };

      orchestrator = new OrchestratorAgent();
      orchestrator.agent = mockAgent;
      orchestrator.llm = {} as any;

      const result = await orchestrator.analyzeAndPlan("Test");

      // Should handle empty strategies - will use fallback
      expect(result.strategies).toBeDefined();
      expect(Array.isArray(result.strategies)).toBe(true);
    });

    it("should handle malformed JSON response", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "This is not valid JSON at all!",
            }),
          ],
        }),
      };

      orchestrator = new OrchestratorAgent();
      orchestrator.agent = mockAgent;
      orchestrator.llm = {} as any;

      const result = await orchestrator.analyzeAndPlan("Test");

      // Should have fallback strategies
      expect(result.strategies).toBeDefined();
      expect(result.rawOutput).toBe("This is not valid JSON at all!\n");
    });
  });
});
