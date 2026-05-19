/**
 * Synthesizer agent for multi-agent reasoning system.
 *
 * Reads query results from markdown files and synthesizes comprehensive answers
 * based on the user's original question.
 */

import { getReasoningLLM } from "../utils/model-setup";
import { ChatOpenAI } from "@langchain/openai";
import { createAgent } from "langchain";
import { HumanMessage, AIMessage, BaseMessage, SystemMessage } from "@langchain/core/messages";
import { readQueryResults, listQueryResults } from "./tools/markdown-tools";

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
3. **Extract the facts** (only if results exist) — ignore technical metadata; pull out names, events, quantities, dates, and connections that are relevant to the question.
4. **Answer directly** (only if results exist) — open with a thorough, explanatory answer to the question. Go beyond a single sentence: explain the key drivers, dynamics, or mechanisms at play, and why they matter. Write 3–5 sentences.
5. **Add supporting detail** (only if results exist) — elaborate with specifics drawn from the results (who, what, when, where, why, how).

**CRITICAL**: You MUST call the read_query_results tool. Do not try to answer without reading the query results first.

## Output Format

**When results exist:**
- **Answer**: A thorough paragraph (3–5 sentences) that directly and fully answers the question — not just a summary statement, but an explanation of the underlying drivers, relationships, and significance.
- **Details**: Supporting facts and context in natural prose or a simple bullet list.

**When no results exist:**
- **Answer**: A clear statement that the knowledge graph has no information about the requested topic.

Do not include sections titled "Limitations", "Data Sources", "Strategies", "Confidence Level", or any other technical meta-section.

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
    strategies?: Strategy[]
  ): Promise<SynthesisResult> {
    if (!this.llm || !this.agent) {
      await this.initialize();
    }

    let userInstruction = `**Question:** ${userQuery}\n\n`;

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
