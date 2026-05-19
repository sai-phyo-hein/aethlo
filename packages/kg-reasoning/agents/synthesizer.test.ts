/**
 * Tests for SynthesizerAgent
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SynthesizerAgent } from "./synthesizer";
import { HumanMessage, AIMessage } from "@langchain/core/messages";

// Mock the dependencies
vi.mock("../utils/model-setup", () => ({
  getReasoningLLM: vi.fn().mockResolvedValue({
    invoke: vi.fn(),
  }),
}));

vi.mock("./tools/markdown-tools", () => ({
  readQueryResults: vi.fn(),
  listQueryResults: vi.fn(),
}));

vi.mock("langchain", () => ({
  createAgent: vi.fn().mockReturnValue({
    invoke: vi.fn(),
  }),
}));

describe("SynthesizerAgent", () => {
  let synthesizer: SynthesizerAgent;

  beforeEach(() => {
    vi.clearAllMocks();
    // Set environment variables for defaults
    process.env.REASONING_PROVIDER = "openai";
    process.env.SYNTHESIZER_MODEL = "gpt-4";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should create an instance with default parameters from env", () => {
      synthesizer = new SynthesizerAgent();

      expect(synthesizer.llmProvider).toBe("openai");
      expect(synthesizer.llmModel).toBe("gpt-4");
      expect(synthesizer.temperature).toBe(0.3);
      expect(synthesizer.llm).toBeNull();
      expect(synthesizer.agent).toBeNull();
    });

    it("should create an instance with custom parameters", () => {
      synthesizer = new SynthesizerAgent("openrouter", "gpt-4o", 0.5);

      expect(synthesizer.llmProvider).toBe("openrouter");
      expect(synthesizer.llmModel).toBe("gpt-4o");
      expect(synthesizer.temperature).toBe(0.5);
    });

    it("should fall back to hardcoded defaults if env vars not set", () => {
      delete process.env.REASONING_PROVIDER;
      delete process.env.SYNTHESIZER_MODEL;

      synthesizer = new SynthesizerAgent();

      expect(synthesizer.llmProvider).toBe("openai");
      expect(synthesizer.llmModel).toBe("gpt-4");
    });
  });

  describe("initialize", () => {
    it("should initialize LLM and agent with tools", async () => {
      synthesizer = new SynthesizerAgent();

      await synthesizer.initialize();

      expect(synthesizer.llm).not.toBeNull();
      expect(synthesizer.agent).not.toBeNull();
      expect(synthesizer.tools).toHaveLength(2); // readQueryResults, listQueryResults
    });

    it("should throw error if initialization fails", async () => {
      const { getReasoningLLM } = await import("../utils/model-setup");
      vi.mocked(getReasoningLLM).mockRejectedValueOnce(new Error("LLM init failed"));

      synthesizer = new SynthesizerAgent();

      await expect(synthesizer.initialize()).rejects.toThrow("LLM init failed");
    });
  });

  describe("synthesizeAnswer", () => {
    beforeEach(async () => {
      synthesizer = new SynthesizerAgent();
    });

    it("should synthesize answer with results", async () => {
      const mockAnswer = `**Answer**: Based on the knowledge graph data, Entity A is connected to Entity B through relationship X. This connection indicates a strong relationship between these entities.

**Details**:
- Entity A has property Y with value Z
- The relationship was established in 2024
- Multiple supporting connections exist in the graph`;

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new HumanMessage({ content: "System prompt and question" }),
            new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: "call_1",
                  name: "read_query_results",
                  args: { filepath: "" },
                },
              ],
            }),
            new AIMessage({
              content: mockAnswer,
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer(
        "What is the relationship between Entity A and Entity B?"
      );

      expect(result.answer).toContain("Entity A is connected to Entity B");
      expect(result.userQuery).toBe("What is the relationship between Entity A and Entity B?");
      expect(result.filesRead).toBeGreaterThan(0);
      expect(result.synthesisQuality).toBeDefined();
    });

    it("should handle no results scenario", async () => {
      const mockAnswer = "**Answer**: The knowledge graph has no information about the requested topic.";

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new HumanMessage({ content: "System prompt" }),
            new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: "call_1",
                  name: "read_query_results",
                  args: { filepath: "" },
                },
              ],
            }),
            new AIMessage({
              content: mockAnswer,
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("What is XYZ?");

      expect(result.answer).toContain("no information");
      expect(result.synthesisQuality).toBe("basic"); // Has structure but short
    });

    it("should include strategy information when provided", async () => {
      const mockAnswer = "This is a synthesized answer based on multiple strategies.";

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: mockAnswer,
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const strategies = [
        { name: "strategy_1", description: "Direct query", approach: "direct" },
        { name: "strategy_2", description: "Expansion", approach: "expansion" },
        { name: "strategy_3", description: "Path finding", approach: "path" },
      ];

      const result = await synthesizer.synthesizeAnswer("Test query", strategies);

      expect(result.userQuery).toBe("Test query");
      // Check that the agent was invoked with instruction mentioning strategies
      const invokeCalls = mockAgent.invoke.mock.calls;
      // messages[1] is the HumanMessage with user instruction
      expect(invokeCalls[0][0].messages[1].content).toContain("3 background queries");
    });

    it("should auto-initialize if not already initialized", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "Auto-initialized answer",
            }),
          ],
        }),
      };

      const { createAgent } = await import("langchain");
      vi.mocked(createAgent).mockReturnValue(mockAgent as any);

      synthesizer = new SynthesizerAgent();

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(synthesizer.llm).not.toBeNull();
      expect(synthesizer.agent).not.toBeNull();
      expect(result.answer).toBe("Auto-initialized answer");
    });

    it("should count tool calls correctly", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: "call_1",
                  name: "read_query_results",
                  args: { filepath: "" },
                },
                {
                  id: "call_2",
                  name: "list_query_results",
                  args: {},
                },
              ],
            }),
            new AIMessage({
              content: "Final answer after reading files",
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.filesRead).toBe(2); // 2 tool calls
    });

    it("should extract only final AI message as answer", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new HumanMessage({ content: "Question" }),
            new AIMessage({
              content: "Intermediate thinking",
              tool_calls: [{ id: "call_1", name: "read_query_results", args: {} }],
            }),
            new AIMessage({
              content: "This is the final answer",
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.answer).toBe("This is the final answer");
      expect(result.answer).not.toContain("Intermediate thinking");
    });

    it("should handle empty response", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "",
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.answer).toBe("");
      expect(result.synthesisQuality).toBe("poor");
    });

    it("should handle agent errors", async () => {
      const mockAgent = {
        invoke: vi.fn().mockRejectedValue(new Error("Agent execution failed")),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      await expect(synthesizer.synthesizeAnswer("Test query")).rejects.toThrow(
        "Agent execution failed"
      );
    });
  });

  describe("quality assessment", () => {
    beforeEach(() => {
      synthesizer = new SynthesizerAgent();
    });

    it("should assess high quality for comprehensive answers", async () => {
      const highQualityAnswer = `**Answer**: According to the knowledge graph, Entity A shows a strong connection to Entity B. The data indicates multiple pathways between these entities, suggesting a robust relationship. This connection is further supported by community analysis showing shared attributes.

**Details**:
- Direct relationship established in 2024
- Multiple supporting connections found
- Community analysis confirms the relationship
- Historical data shows consistent patterns`;

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: highQualityAnswer,
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.synthesisQuality).toBe("high");
    });

    it("should assess medium quality for structured answers without evidence keywords", async () => {
      const mediumQualityAnswer = `Entity A is connected to Entity B. The relationship was established in 2024 and shows multiple supporting connections.

**Details**:
- Connection type: Direct
- Established: 2024
- Supporting data: Multiple entries`;

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: mediumQualityAnswer,
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.synthesisQuality).toBe("medium");
    });

    it("should assess basic quality for simple answers", async () => {
      const basicAnswer = "Entity A is connected to Entity B through relationship X.";

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: basicAnswer,
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.synthesisQuality).toBe("basic");
    });

    it("should assess poor quality for very short answers", async () => {
      const poorAnswer = "No information available.";

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: poorAnswer,
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.synthesisQuality).toBe("poor");
    });
  });

  describe("system prompt integration", () => {
    it("should include system prompt in instruction", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "Answer",
            }),
          ],
        }),
      };

      synthesizer = new SynthesizerAgent();
      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      await synthesizer.synthesizeAnswer("What is X?");

      const invokeCalls = mockAgent.invoke.mock.calls;
      const systemMessage = invokeCalls[0][0].messages[0].content;
      const userMessage = invokeCalls[0][0].messages[1].content;

      // Check for key system prompt elements in messages[0] (SystemMessage)
      expect(systemMessage).toContain("Knowledge Answer Synthesizer");
      expect(systemMessage).toContain("read_query_results");
      expect(systemMessage).toContain("No Results = No Answer");
      
      // Check for user query in messages[1] (HumanMessage)
      expect(userMessage).toContain("What is X?");
    });

    it("should instruct agent to call read_query_results tool", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "Answer",
            }),
          ],
        }),
      };

      synthesizer = new SynthesizerAgent();
      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      await synthesizer.synthesizeAnswer("Test query");

      const invokeCalls = mockAgent.invoke.mock.calls;
      const userMessage = invokeCalls[0][0].messages[1].content;

      expect(userMessage).toContain('read_query_results tool with filepath=""');
    });
  });

  describe("edge cases", () => {
    beforeEach(() => {
      synthesizer = new SynthesizerAgent();
    });

    it("should handle empty strategies array", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "Answer without strategies",
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query", []);

      expect(result.answer).toBe("Answer without strategies");
      // Should not mention background queries
      const invokeCalls = mockAgent.invoke.mock.calls;
      expect(invokeCalls[0][0].messages[0].content).not.toContain("background queries");
    });

    it("should handle undefined strategies", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "Answer",
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query", undefined);

      expect(result.answer).toBe("Answer");
    });

    it("should handle messages without tool_calls property", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "Simple answer without tool calls",
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.answer).toBe("Simple answer without tool calls");
      expect(result.filesRead).toBe(0);
    });

    it("should trim whitespace from answer", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "   Answer with whitespace   \n\n",
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.answer).toBe("Answer with whitespace");
    });

    it("should handle very long answers", async () => {
      const longAnswer = "This is a very detailed answer. ".repeat(100); // ~3000 chars

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: longAnswer,
            }),
          ],
        }),
      };

      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("Test query");

      expect(result.answer.length).toBeGreaterThan(1000);
      expect(result.synthesisQuality).toBeDefined();
    });
  });

  describe("multilingual support", () => {
    it("should handle Thai language queries", async () => {
      const thaiAnswer = "ตามข้อมูลในกราฟความรู้ พบว่า Entity A มีความสัมพันธ์กับ Entity B";

      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: thaiAnswer,
            }),
          ],
        }),
      };

      synthesizer = new SynthesizerAgent();
      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("หมู่ 1 มีอะไรบ้าง?");

      expect(result.answer).toContain("Entity A");
      expect(result.userQuery).toBe("หมู่ 1 มีอะไรบ้าง?");
    });

    it("should preserve answer language", async () => {
      const mockAgent = {
        invoke: vi.fn().mockResolvedValue({
          messages: [
            new AIMessage({
              content: "英語の回答です", // Japanese
            }),
          ],
        }),
      };

      synthesizer = new SynthesizerAgent();
      synthesizer.agent = mockAgent;
      synthesizer.llm = {} as any;

      const result = await synthesizer.synthesizeAnswer("日本語の質問");

      expect(result.answer).toBe("英語の回答です");
    });
  });
});
