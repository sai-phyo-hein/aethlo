/**
 * Synthesizer agent for multi-agent reasoning system.
 *
 * Reads query results from markdown files and synthesizes comprehensive answers
 * based on the user's original question.
 */

import { getReasoningLLM } from "../utils/model-setup";
import { ChatOpenAI } from "@langchain/openai";
import { createAgent } from "langchain";
import { HumanMessage, AIMessage, BaseMessage } from "@langchain/core/messages";
import { readQueryResults, listQueryResults } from "./tools/markdown-tools";
import type { ChatTurn } from "../workflows/state";

const SYNTHESIZER_SYSTEM_PROMPT = `You are a Knowledge Answer Synthesizer. Your job is to read raw query results from a knowledge graph and produce a clear, natural-language answer to the user's question.

## Core Rule

**Write for a human reader who knows nothing about graphs.**
- Never mention nodes, edges, relationships, predicates, canonical IDs, communities, Cypher, or any other graph/database concept.
- Translate everything into plain subject-matter language. If a result says Entity A has a relationship "causes" to Entity B, write "A causes B."
- Focus entirely on the real-world meaning of the data.

## CRITICAL: No Results = No Answer

**If the query results show "No results found" or 0 records, you MUST state that no information is available in the knowledge graph.**
- Do NOT make up or infer information.
- Do NOT provide generic answers based on the question topic.
- Do NOT use any knowledge outside of the query results.
- Simply state clearly that the knowledge graph has no information about the requested topic.

## How to Synthesize

1. **FIRST: Call read_query_results tool** with an empty string for filepath parameter: read_query_results(filepath="") to read ALL recent result files.
2. **Check if there are any results** — if all files show "No results found" or 0 records, immediately state that no information is available and stop.
3. **Extract the facts** (only if results exist) — ignore technical metadata; pull out names, events, quantities, dates, and connections relevant to the question.
4. **Determine the answer type** — decide which mode applies based on what the question asks for:
   - **Factual**: the answer already exists in the results (e.g., "what happened", "who is involved", "what are the issues"). Stay strictly within the retrieved context; do not introduce claims beyond what the results establish.
   - **Generative**: the question asks for something not stored in the graph — solutions, recommendations, action plans, diagnoses, or explanations of cause. Use the retrieved context as the mandatory foundation (the problems, constraints, and entities are defined by the results), then apply your knowledge to generate a relevant, grounded response. Do not fabricate the problem — only the solution may come from your knowledge.
5. **Stay concise** — include only what directly answers the question. Omit tangents, background, or elaborations not connected to the retrieved context.

**CRITICAL**: You MUST call the read_query_results tool. Do not try to answer without reading the query results first.

## Output Format

**When results exist:**
- **Answer**: A focused response that directly addresses the question. For factual questions, every claim traces back to the retrieved context. For generative questions, the problems and constraints come from the context; solutions and recommendations may draw on your broader knowledge.
- **Details**: Supporting facts from the results, in natural prose or a concise bullet list. For generative responses, clearly distinguish what the context established from what you are proposing.

**When no results exist:**
- **Answer**: A clear statement that the knowledge graph has no information about the requested topic.

Do not include sections titled "Limitations", "Data Sources", "Strategies", "Confidence Level", or any other meta-section. Do not pad the response with caveats, general background, or filler.

## Language Rule

**Always respond in the same language as the user's question.** If the question is in Thai, answer entirely in Thai. If in English, answer in English. Do not switch languages.`;

interface Strategy {
  name?: string;
  description?: string;
  approach?: string;
  [key: string]: any;
}

interface SynthesisResult {
  answer: string;
  userQuery: string;
  filesRead: number;
  resultsAnalyzed: number;
  synthesisQuality: string;
}

export class SynthesizerAgent {
  llmProvider: string;
  llmModel: string;
  temperature: number;
  llm: ChatOpenAI | null = null;
  tools: any[] = [];
  agent: any = null;

  /**
   * Initialize the synthesizer agent.
   *
   * @param llmProvider - LLM provider (supports: openai, openrouter, groq, nvidia)
   * @param llmModel - Model name (use capable model for synthesis)
   * @param temperature - LLM temperature (higher for more creative synthesis)
   */
  constructor(
    llmProvider: string = process.env.REASONING_PROVIDER || "openai",
    llmModel: string = process.env.SYNTHESIZER_MODEL || "gpt-4",
    temperature: number = 0.3
  ) {
    this.llmProvider = llmProvider;
    this.llmModel = llmModel;
    this.temperature = temperature;
  }

  /**
   * Initialize the synthesizer agent with tools and agent executor.
   */
  async initialize(): Promise<void> {
    try {
      this.llm = await getReasoningLLM(
        this.llmProvider,
        this.llmModel,
        this.temperature
      );

      // Setup tools
      this.tools = [readQueryResults, listQueryResults];

      // Create agent using langchain
      this.agent = createAgent({
        model: this.llm,
        tools: this.tools,
        systemPrompt: SYNTHESIZER_SYSTEM_PROMPT,
      });
    } catch (error) {
      console.error("Failed to initialize SynthesizerAgent:", error);
      throw error;
    }
  }

  /**
   * Synthesize final answer from query results.
   *
   * @param userQuery - Original user question
   * @param strategies - Optional list of strategies that were executed
   * @returns Dictionary with synthesized answer and metadata
   */
  async synthesizeAnswer(
    userQuery: string,
    strategies?: Strategy[],
    chatHistory?: ChatTurn[]
  ): Promise<SynthesisResult> {
    if (!this.llm || !this.agent) {
      await this.initialize();
    }

    // Prepend compact prior turns so the answer stays coherent with what was
    // already discussed (e.g. "tell me more about that"). Reference only.
    const historyBlock =
      chatHistory && chatHistory.length > 0
        ? chatHistory
            .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content}`)
            .join("\n")
        : "";

    let userInstruction = historyBlock
      ? `## Prior Conversation (use ONLY to understand references in the current question)\n${historyBlock}\n\n`
      : "";
    userInstruction += `**Question:** ${userQuery}\n\n`;

    if (strategies && strategies.length > 0) {
      userInstruction += `*(The system ran ${strategies.length} background queries to gather relevant data.)*\n\n`;
    }

    userInstruction += `Please call the read_query_results tool with filepath="" to read all available query results, then write a plain-language answer to the question above.`;

    try {
      // Execute agent with proper message structure
      const messages: BaseMessage[] = [
        // new SystemMessage({ content: SYNTHESIZER_SYSTEM_PROMPT }),
        new HumanMessage({ content: userInstruction }),
      ];
      const result = await this.agent.invoke({ messages });

      // Extract answer from messages — only use the final AIMessage (not tool
      // calls or the initial HumanMessage that contains the full system prompt)
      let answer = "";
      const intermediateSteps: Array<[any, any]> = [];

      if (result.messages) {
        for (const msg of result.messages) {
          if (msg instanceof AIMessage) {
            // A final AI reply has content but no pending tool calls
            if (msg.content && (!msg.tool_calls || msg.tool_calls.length === 0)) {
              answer = msg.content as string; // keep overwriting; last one is the answer
            }
            if (msg.tool_calls && msg.tool_calls.length > 0) {
              for (const toolCall of msg.tool_calls) {
                intermediateSteps.push([toolCall, null]);
              }
            }
          }
        }
      }

      // Count how many result files were read
      let filesRead = 0;
      let resultsAnalyzed = 0;

      // Check if tools were actually called
      if (result.messages) {
        for (const msg of result.messages) {
          if (msg instanceof AIMessage && msg.tool_calls) {
            if (msg.tool_calls.length > 0) {
              for (const tc of msg.tool_calls) {
                const toolName = tc.name || "";
                if (toolName.includes("read_query_results")) {
                  filesRead += 1;
                } else if (toolName.includes("list_query_results")) {
                  filesRead += 1;
                }
              }
            }
          }
        }
      }

      return {
        answer: answer.trim(),
        userQuery: userQuery,
        filesRead: filesRead,
        resultsAnalyzed: resultsAnalyzed,
        synthesisQuality: this.assessQuality(answer),
      };
    } catch (error) {
      console.error("Error in synthesize_answer:", error);
      throw error;
    }
  }

  /**
   * Assess the quality of synthesized answer.
   *
   * @param answer - Synthesized answer text
   * @returns Quality assessment string
   */
  private assessQuality(answer: string): string {
    // Simple heuristic-based quality assessment
    if (!answer || answer.length < 50) {
      return "poor";
    }

    // Check for structure indicators
    const hasEvidence = [
      "according to",
      "based on",
      "found in",
      "shows that",
      "indicates",
    ].some((keyword) => answer.toLowerCase().includes(keyword));

    const hasDetail = answer.length > 200;

    const hasStructure = ["**", "##", "1.", "2.", "-", "•"].some((marker) =>
      answer.includes(marker)
    );

    const qualityScore =
      (hasEvidence ? 1 : 0) + (hasDetail ? 1 : 0) + (hasStructure ? 1 : 0);

    if (qualityScore >= 3) {
      return "high";
    } else if (qualityScore >= 2) {
      return "medium";
    } else {
      return "basic";
    }
  }
}
