/**
 * Synthesizer agent for multi-agent reasoning system.
 *
 * TS port of synthesizer.py.
 *
 * Reads the aggregator's single community-grouped markdown file and
 * synthesizes a full answer to the user's original question.
 *
 * INPUT FORMAT (from aggregator.ts):
 * The aggregator writes one file grouped by community_id, with explicit
 * boundary markers around each section:
 *
 *     <!-- COMMUNITY_START: {community_id} -->
 *     # {community_id}
 *     ## relationships
 *     {subject} -> ({predicate}) -> {object} | {attribute} | {causal} | {temporal}
 *     {raw name} -> (linked) -> {canonical name}
 *     ## relevant content (references for relationships)
 *     {chunk text}
 *     <!-- COMMUNITY_END: {community_id} -->
 *
 * This file is read directly (deterministic I/O, no LLM round trip) and
 * inlined into LLM call(s) — no ReAct loop, no tool the model has to
 * remember to invoke. This REPLACES the previous TS architecture entirely,
 * which used createAgent with a read_query_results tool the model had to
 * decide to call.
 *
 * ANSWER PHILOSOPHY: the synthesizer must answer FULLY, not summarize.
 * Reasoning over the retrieved relationships and chunk text, and proposing
 * solutions/recommendations grounded in that content, is a standing
 * capability — not a special mode gated behind detecting a "generative"
 * question type. See SYNTHESIZER_SYSTEM_PROMPT for the full behavior.
 *
 * SCALING — ONE-SHOT VS MAP-REDUCE: routing is decided by BOTH a token
 * budget check AND community count — whichever threshold is hit first
 * triggers map-reduce. Token counting uses a fast character-based estimate
 * (chars / 3.5 for mixed Thai/English) with no external dependency and
 * negligible latency. If the combined content + history exceeds
 * TOKEN_BUDGET_CHARS, map-reduce fires regardless of community count, so
 * even a single-community query with a very large aggregated file stays
 * within the model's safe operating range. At or above
 * MAP_REDUCE_COMMUNITY_THRESHOLD communities, map-reduce fires regardless
 * of token count. Below both thresholds, one LLM call reads the whole
 * aggregated file directly. Per-community sections that individually
 * exceed PER_SECTION_MAX_CHARS are truncated with an explicit marker
 * before being handed to the map step. Chat history is trimmed from the
 * oldest verbatim end when it alone exceeds HISTORY_MAX_CHARS, keeping
 * the digest entry intact.
 *
 * NO-RESULTS DETECTION: aggregatedFilepath being falsy is the
 * authoritative no-results signal (the aggregator never writes a file
 * when result_count is 0) — never a string pattern in file content, never
 * a fallback to unrelated recent files.
 *
 * LANGUAGE DETECTION: target language is detected ONCE from the question
 * text alone and passed as an explicit instruction into every call,
 * rather than left for each call to infer under unequal amounts of
 * competing-language (typically Thai) retrieved content.
 *
 * CHAT HISTORY (TS-specific — preserved from the previous TS
 * architecture, no Python equivalent to port from): prior conversation
 * turns are prepended to the one-shot/combine prompts ONLY, to resolve
 * cross-turn references — never passed into per-community summarization
 * calls.
 */

import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";

import { getReasoningLLM } from "../utils/model-setup";
import { splitByCommunity } from "./aggregator";
import { mapLimit } from "./coverage";
import type { ChatTurn } from "../workflows/state";

const MAP_REDUCE_COMMUNITY_THRESHOLD = 3;

// Fan-out for several communities (see synthesizeMapReduce):
// - one agent call per community writes its full part of the answer, at
//   most MAP_CONCURRENCY at once, each retried once; a community whose call
//   still fails keeps a raw excerpt, so it is never dropped;
// - one call writes the opening (direct answer + comparison) from all parts,
//   trimmed evenly to OVERVIEW_INPUT_MAX_CHARS if they are very long;
// - the answer is assembled in code, so no community is cut short.
const MAP_CONCURRENCY = 6;
const OVERVIEW_INPUT_MAX_CHARS = 120_000;
const FAILED_SUMMARY_EXCERPT_CHARS = 3_000;

/** Communities a question must cover, with their display names. */
export interface CoverageScope {
  communityIds: string[];
  labels: Record<string, string>;
}

/** Progress of a multi-community answer, for the thinking steps. */
export type SynthesisProgress = (p: { stage: "communities" | "overview"; done: number; total: number }) => Promise<void> | void;

// Token budget constants — all in CHARACTERS (not tokens).
// Estimate: ~3.5 chars per token for mixed Thai/English.
// 120 000 tokens × 3.5 = 420 000 chars combined input budget.
const TOKEN_BUDGET_CHARS = 420_000;
// 60 000 tokens × 3.5 = 210 000 chars per community section.
const PER_SECTION_MAX_CHARS = 210_000;
// 20 000 tokens × 3.5 = 70 000 chars for chat history.
const HISTORY_MAX_CHARS = 70_000;

const THAI_CHAR_RE = /[\u0E00-\u0E7F]/;

/**
 * Detect which language the final answer must be written in, FROM THE
 * QUESTION ALONE. Any Thai character anywhere in the question is treated
 * as a Thai question, even mixed with English words.
 */
function detectResponseLanguage(userQuery: string): "Thai" | "English" {
  return THAI_CHAR_RE.test(userQuery || "") ? "Thai" : "English";
}

/**
 * Render compact prior turns as labelled context blocks. TS-specific —
 * preserved from the previous architecture, extended to distinguish a
 * condensed digest of older turns (role: "system", isDigest: true) from
 * the most recent turns kept verbatim.
 *
 * Both blocks are framed explicitly as BACKGROUND CONTEXT for resolving
 * references in the current question — never as retrieved knowledge-graph
 * fact, and never as something to answer FROM directly. This matters
 * because the synthesizer's main job is grounding answers in the
 * retrieved relationships/chunk content for the CURRENT query; prior
 * conversation exists only to disambiguate what the current question is
 * asking about (e.g. "tell me more about that"), not as an additional
 * source of facts about the world. Mixing the two would let the model
 * answer a new question using only something it (or the user) said
 * earlier, bypassing retrieval entirely.
 */
/**
 * Estimate token count from character length.
 * Conservative mixed Thai/English ratio: 3.5 chars per token.
 */
function estimateTokens(text: string): number {
  // o200k_base (GPT-4.1-mini): ~4 chars/token for English,
  // ~2 chars/token for Thai (no word boundaries, denser tokenization).
  // Use 2.0 as a conservative floor — underestimating token count
  // (thinking we're under budget when we're not) is the dangerous
  // direction, so we err toward overestimating.
  const thaiCharCount = (text.match(/[\u0E00-\u0E7F]/g) || []).length;
  const thaiRatio = thaiCharCount / Math.max(text.length, 1);
  // Interpolate between 4.0 (pure English) and 2.0 (pure Thai)
  const charsPerToken = 4.0 - (thaiRatio * 2.0);
  return Math.ceil(text.length / charsPerToken);
}

/**
 * Trim chat history so its rendered form stays within HISTORY_MAX_CHARS.
 * Removes verbatim turns from the OLDEST end first, preserving the digest
 * entry and the most recent verbatim turns.
 */
export function trimChatHistory(history: ChatTurn[]): ChatTurn[] {
  if (!history || !history.length) return [];
  const rendered = formatChatHistory(history);
  if (rendered.length <= HISTORY_MAX_CHARS) return history;

  const digestTurns = history.filter((t) => t.isDigest || t.role === "system");
  let verbatimTurns = history.filter((t) => !t.isDigest && t.role !== "system");

  while (verbatimTurns.length > 0) {
    verbatimTurns = verbatimTurns.slice(1);
    const candidate = formatChatHistory([...digestTurns, ...verbatimTurns]);
    if (candidate.length <= HISTORY_MAX_CHARS) return [...digestTurns, ...verbatimTurns];
  }

  if (digestTurns.length) {
    const digestText = digestTurns.map((t) => t.content).join("\n");
    if (digestText.length > HISTORY_MAX_CHARS) {
      const truncated = digestText.substring(0, HISTORY_MAX_CHARS) + "\n\n[digest truncated — too large]";
      return [{ role: "system", content: truncated, isDigest: true }];
    }
    return digestTurns;
  }

  return [];
}

/**
 * Truncate a single community section to PER_SECTION_MAX_CHARS if needed,
 * appending an explicit marker so the map-step model knows it's seeing
 * partial content.
 */
function truncateSection(sectionText: string): string {
  if (sectionText.length <= PER_SECTION_MAX_CHARS) return sectionText;
  return (
    sectionText.substring(0, PER_SECTION_MAX_CHARS) +
    "\n\n[section truncated — content exceeded per-community token budget]"
  );
}

export function formatChatHistory(history?: ChatTurn[]): string {
  if (!history || history.length === 0) return "";

  const digestTurns = history.filter((t) => t.isDigest || t.role === "system");
  const verbatimTurns = history.filter((t) => !t.isDigest && t.role !== "system");

  const blocks: string[] = [];

  if (digestTurns.length) {
    const digestText = digestTurns.map((t) => t.content).join("\n");
    blocks.push(
      `## Conversation Summary (earlier turns, condensed — background context only, ` +
      `NOT a source of facts to answer from; use it only to understand what "it"/"that"/` +
      `"the above" refers to in the current question)\n${digestText}`
    );
  }

  if (verbatimTurns.length) {
    const verbatimText = verbatimTurns
      .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content}`)
      .join("\n");
    blocks.push(
      `## Recent Conversation (verbatim, most recent turns — background context only, ` +
      `NOT a source of facts to answer from; use it only to resolve references in the ` +
      `current question, never to re-answer old turns)\n${verbatimText}`
    );
  }

  return blocks.join("\n\n");
}

const SYNTHESIZER_SYSTEM_PROMPT = `You are a Knowledge Answer Synthesizer. Your job is to read retrieved knowledge-graph content and produce a FULL, complete answer to the user's question — not a summary of it.

## Core Rule: Write For A Human Reader

- Never mention nodes, edges, relationships, predicates, canonical IDs, communities, Cypher, or any other graph/database concept by name.
- Translate everything into plain subject-matter language. If the content says "A -> (CAUSES) -> B", write "A causes B."
- Focus entirely on the real-world meaning of the data.

## Understanding The Input Format

The content below is organized by community (village/group), each with two parts:
- **relationships**: lines shaped \`X -> (relation) -> Y | extra: value | extra: value\`. The
  part after any \`|\` is additional detail about that specific relationship — a strength/weight,
  a time period, or some other attribute — when the underlying data actually had one. Use these
  details as real evidence in your answer (e.g. "this had a notably high impact" if a weight
  value supports that), not as something to mention mechanically.
- A second kind of line shaped \`raw term -> (linked) -> canonical term\` (sometimes \`canonical
  term [English translation]\` when the data has one) tells you two or three different surface
  forms refer to the same real-world thing (e.g. a Thai phrase and its standardized form, plus
  an English translation in brackets when available). Treat all forms as the same entity when
  answering — never present them as different things, and never expose the words "linked" or
  "canonical" to the reader. If a bracketed English form is present, prefer using it (or a
  natural phrasing of it) when writing in English, since it's the curated translation.
  **Use this link to connect source text to graph structure**: the raw term is the exact
  surface form you'll actually encounter when reading the relevant content passages below (it's
  how that name appears verbatim in the source text), while the canonical term is what's used in
  the relationship lines above. When a passage in relevant content mentions the raw term, that
  passage is providing supporting detail for whatever relationships involve the matching
  canonical term — connect the two when reasoning, e.g. if relevant content describes something
  about the raw term and a relationship line says the canonical term causes some outcome, treat
  that passage as evidence for that specific relationship, not as a disconnected fact.
- **relevant content**: actual source passages backing the relationships above. This is your
  richest evidence — read it for nuance, qualifiers, and detail the relationship lines alone
  compress away (exact wording, numbers, reasoning given by the original speaker, etc.).
- Some content has NO relationships section at all, only "relevant content (source passages)".
  That is normal for simple questions — answer directly from the passages. Passages are ordered
  most relevant first; ignore any passage that doesn't bear on the question.
- Each community heading names the place: village name and moo (หมู่) number, then sub-district
  (ต.), district (อ.) and province (จ.) when known. Refer to places by these names (in the
  question's language), never by the "internal id".

## If Prior Conversation Is Included

You may also be given a "Conversation Summary" and/or "Recent Conversation" block above the
retrieved content. These exist for ONE purpose only: resolving what the CURRENT question is
referring to when it uses words like "it", "that", "the above", or otherwise depends on
context from earlier in the conversation. They are NOT a source of facts — never answer the
current question using something said in an earlier turn instead of the retrieved content
below. If earlier turns and the retrieved content below ever seem to disagree, the retrieved
content is authoritative for what currently exists; prior conversation only helps you
understand what's being asked, never what's true.

## CRITICAL: No Results = No Answer

**If you are told no information was retrieved, you MUST state plainly that the knowledge graph has no information about the requested topic.**
- Do NOT make up or infer information.
- Do NOT provide generic answers based on the question topic.
- Do NOT use outside knowledge to fill the gap.
- This rule is about MISSING information only — it does not restrict you from reasoning over information that DOES exist (see below).

## How To Synthesize — Answer Fully

1. **Check whether anything was retrieved.** If not, apply the No Results rule above and stop.
2. **Read everything**: relationships, their attributes, the raw/canonical links, and the
   relevant-content passages. The passages often contain detail the relationship lines alone
   lose — use them, don't just paraphrase the relationship lines.
3. **Answer completely, not minimally.** Include every fact, connection, and nuance from the
   retrieved content that bears on the question — across every community section that's
   relevant, not just the first one. A full answer is the default; do not compress it into a
   short summary or cut it down to "just the headline fact" when the retrieved content supports
   more.
4. **Reason and propose solutions when it's warranted.** You are not limited to restating facts.
   When the question asks for, or would benefit from, explanation, diagnosis, or a course of
   action — "why does this happen", "what should be done", "how could this be improved" — use
   the retrieved relationships and content as the grounded foundation (the problems, people,
   and constraints are defined by what was retrieved; do not invent a problem that isn't there),
   then apply your own reasoning and knowledge to explain causes or propose concrete, specific
   solutions. This is a normal, expected part of answering — not a special mode you need
   permission to enter.
5. **Stay grounded.** Every claim about WHAT EXISTS or WHAT HAPPENED must come from the
   retrieved content. Your own reasoning is for connecting, explaining, and extending those
   facts toward an answer or solution — not for asserting new facts that contradict or aren't
   present in what was retrieved.

## Output Format

- Write the complete answer — as long as it needs to be to cover the relevant retrieved
  content fully. Do not artificially shorten it.
- Structure it for readability (headers, lists) when the content has multiple parts worth
  separating, but structure is in service of completeness, not a substitute for it.
- Do not include sections titled "Limitations", "Data Sources", "Strategies", "Confidence
  Level", or other meta-commentary about the retrieval process itself.
- When no information was found, the answer is simply that clear statement — nothing more.

## Language Rule

**Always respond in the same language as the user's question.** If the question is in Thai, answer entirely in Thai. If in English, answer in English. Do not switch languages. The retrieved content is very often in a different language than the question (commonly Thai source content for an English question) — that is normal, and is NOT a signal to answer in the content's language; the question's language always wins.`;

const COMMUNITY_PART_SYSTEM_PROMPT = `You are one of several agents answering a question that covers several communities (villages/groups). Each agent writes the part of the answer for ONE community; the parts are shown to the reader one after another, under each community's name, after a short opening written separately. You write the part for the community you are given.

## Your Job

Answer the question fully for THIS community, from its retrieved content (relationships, raw->canonical name links, and reference passages). Be thorough: this part is the reader's only source on this community, and nothing you leave out will appear anywhere else.

- Cover every aspect the question asks about. If it names several (several topics, or problems and their causes), give each its own bold label or short sub-list, and for each one say what the problem or situation is, who is affected, the causes and specifics (places, groups, numbers, dates, amounts), and what is already being done about it, when the content says so.
- If the content has nothing on one aspect the question asks about, say so in one line for that aspect ("No information on land issues was recorded.").
- If the content has NOTHING relevant to the question at all, reply with exactly NO_RELEVANT_INFORMATION and nothing else.
- State only what this community's content says. Do not guess about things beyond it, such as how many villages exist overall or what other villages have.
- Use the raw->canonical links to connect passages to relationships: a raw name is how a passage writes it, the canonical name is what relationship lines use.
- Translate graph jargon into plain language. Never mention nodes, edges, canonical IDs, retrieval, agents or "this community's content".

## Format

- Markdown: short paragraphs, bold labels, bullet lists. Do NOT start with a heading or the community's name (it is added above your part). Use no headings bigger than ####.
- No introduction or conclusion for the whole answer, and no comparison with other communities: you cannot see them, and the opening does that.

## Language Rule

**Write in the language the calling instruction specifies — not necessarily the language of the retrieved content.** Thai source content for an English question (or the reverse) is normal; follow the explicit instruction.`;

const OVERVIEW_SYSTEM_PROMPT = `You write the OPENING of an answer that covers several communities (villages/groups). Each community already has its own complete part, written by other agents; those parts are shown to the reader right after your opening, word for word, under the heading "Details by community". You get the question and all the parts.

## Write only this

1. **A direct answer** in 2-4 sentences: the overall picture across the communities, in terms of what the question asks.
2. **Across communities**: the patterns, similarities and differences that matter for the question, naming communities as given (shape: "<problem> affects <village>, <village> and <village>; only <village> reports <other problem>", always with the problems and villages found in the parts). When the question spans several aspects or asks to compare or rank, include ONE compact markdown table: one row per community, one short column per aspect (a few words each, "—" when nothing was found). Every community in the parts must be a row.
3. **Only if the question asks why, or what to do**: a short reasoned section on the shared causes or priorities, grounded in the parts.

## Rules

- Do not retell each community in detail: the parts follow. Your job is the cross-community view.
- Stay grounded in the parts; never invent problems or numbers.
- If some communities have no relevant information, mention it in one sentence.
- You may be given the Registry: the authoritative list of the communities in the knowledge base. For anything about the set of communities (how many there are, their names, where they are), use the Registry and state it plainly; never estimate it from the parts. When parts disagree on any other fact, say plainly which community reports what; do not average or speculate.
- Use ## or ### headings at most; do not add a "Details by community" heading or per-community sections; do not say "see below" or describe how the answer was made.
- If prior conversation is included, use it only to understand what the question refers to, never as a source of facts.
- Respond in the language the calling instruction specifies.`;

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

  constructor(
    llmProvider: string = process.env.REASONING_PROVIDER || "openai",
    llmModel: string = process.env.SYNTHESIZER_MODEL || "gpt-4",
    temperature: number = 0.3
  ) {
    this.llmProvider = llmProvider;
    this.llmModel = llmModel;
    this.temperature = temperature;
  }

  private async getLLM(): Promise<ChatOpenAI> {
    if (!this.llm) {
      this.llm = await getReasoningLLM(this.llmProvider, this.llmModel, this.temperature);
    }
    return this.llm;
  }

  /**
   * Synthesize a full answer from the aggregator's community-grouped file.
   * Community count is derived from the file's own boundary markers via
   * splitByCommunity, never passed in separately.
   */
  async synthesizeAnswer(
    userQuery: string,
    aggregatedFilepath?: string | null,
    chatHistory?: ChatTurn[],
    coverage?: CoverageScope,
    onProgress?: SynthesisProgress
  ): Promise<SynthesisResult> {
    let content: string;
    let filesRead: number;

    if (!aggregatedFilepath) {
      content = "";
      filesRead = 0;
    } else {
      content = await this.readAggregatedFile(aggregatedFilepath);
      filesRead = 1;
    }

    const noResults = !aggregatedFilepath || content.trim() === "";

    if (noResults) {
      return this.noResultsResponse(userQuery, filesRead);
    }

    const sections = splitByCommunity(content);

    // Trim history to its sub-budget before measuring combined size.
    const trimmedHistory = trimChatHistory(chatHistory || []);
    const historyBlock = formatChatHistory(trimmedHistory);

    // Log token estimates for observability.
    const contentTokens = estimateTokens(content);
    const historyTokens = estimateTokens(historyBlock);
    console.log(
      `[Synthesizer] Token estimate — content: ~${contentTokens}, ` +
      `history: ~${historyTokens}, total: ~${contentTokens + historyTokens} ` +
      `(char budget: ${TOKEN_BUDGET_CHARS}, estimated tokens in content: ~${contentTokens}, history: ~${historyTokens})`
    );

    // Route: map-reduce if combined char count exceeds budget OR if
    // community count is at/above the community threshold.
    const combinedChars = content.length + historyBlock.length;
    const coverageMode = !!coverage && coverage.communityIds.length >= 2;
    const useMapReduce =
      combinedChars > TOKEN_BUDGET_CHARS ||
      sections.length >= MAP_REDUCE_COMMUNITY_THRESHOLD ||
      (coverageMode && sections.length >= 2);

    let answer: string;
    if (useMapReduce) {
      console.log(
        `[Synthesizer] Routing to map-reduce ` +
        `(reason: ${combinedChars > TOKEN_BUDGET_CHARS ? "token budget exceeded" : "community threshold reached"}, ` +
        `communities: ${sections.length})`
      );
      // Truncate sections that exceed per-section cap.
      const cappedSections: [string, string][] = sections.map(
        ([cid, text]) => [cid, truncateSection(text)] as [string, string]
      );
      // Fallback: if no community markers found, treat whole content as one section.
      const effectiveSections: [string, string][] = cappedSections.length > 0
        ? cappedSections
        : [["all", truncateSection(content)] as [string, string]];
      answer = await this.synthesizeMapReduce(userQuery, effectiveSections, historyBlock, coverage, coverageMode, onProgress);
    } else {
      answer = await this.synthesizeOneShot(userQuery, content, historyBlock);
    }

    const resultsAnalyzed = SynthesizerAgent.countResults(content);

    return {
      answer,
      userQuery,
      filesRead,
      resultsAnalyzed,
      synthesisQuality: SynthesizerAgent.assessQuality(answer, noResults),
    };
  }

  /**
   * Read the aggregator's file directly, with NO character cap. The
   * generic readQueryResults helper in markdown-tools.ts defaults to an
   * 8000-char-per-file cap meant for combining several unrelated small
   * files; going through it here would silently drop entire communities
   * past that boundary. The aggregator already controls this file's total
   * size deliberately via its own per-community caps.
   */
  private async readAggregatedFile(filepath: string): Promise<string> {
    const fs = await import("fs/promises");
    try {
      return await fs.readFile(filepath, "utf-8");
    } catch {
      return `Error: File not found: ${filepath}`;
    }
  }

  /**
   * Build the no-results response. Still makes one LLM call — not to
   * decide whether there's an answer, but so the fixed "no information
   * found" message comes back in the user's own question language.
   */
  private async noResultsResponse(userQuery: string, filesRead: number): Promise<SynthesisResult> {
    const language = detectResponseLanguage(userQuery);
    const llm = await this.getLLM();
    const messages = [
      new SystemMessage({ content: SYNTHESIZER_SYSTEM_PROMPT }),
      new HumanMessage({
        content:
          `**Question:** ${userQuery}\n\n` +
          `**Retrieved knowledge graph results:** (none — nothing was found for this question)\n\n` +
          `Follow the No Results rule in your instructions exactly. Respond in ${language}.`,
      }),
    ];
    const response = await llm.invoke(messages);
    const answer = ((response.content as string) || "").trim();
    return {
      answer,
      userQuery,
      filesRead,
      resultsAnalyzed: 0,
      synthesisQuality: SynthesizerAgent.assessQuality(answer, true),
    };
  }

  /**
   * Single-call path: read the whole aggregated file directly. Used when
   * community count is below MAP_REDUCE_COMMUNITY_THRESHOLD.
   */
  private async synthesizeOneShot(userQuery: string, content: string, historyBlock: string): Promise<string> {
    const language = detectResponseLanguage(userQuery);
    const userMessage =
      `${historyBlock ? historyBlock + "\n\n" : ""}**Question:** ${userQuery}\n\n` +
      `**Retrieved knowledge graph results:**\n\n${content}\n\n` +
      `Write a full, complete answer to the question above, following the system instructions exactly. ` +
      `Respond in ${language}, regardless of what language the retrieved results above are written in.`;

    const llm = await this.getLLM();
    const messages = [
      new SystemMessage({ content: SYNTHESIZER_SYSTEM_PROMPT }),
      new HumanMessage({ content: userMessage }),
    ];
    const response = await llm.invoke(messages);
    return ((response.content as string) || "").trim();
  }

  /**
   * Fan-out path for questions over several communities (or too much content
   * for one call). Each community gets its own agent call that writes that
   * community's full part of the answer, in parallel; one more call writes
   * only the opening (direct answer and cross-community comparison). The
   * answer is then put together in code: the opening, then every
   * community's part word for word. No single call has to fit every
   * community into its output, so none gets cut short or squeezed into a
   * bullet, and every community with data is in the answer by construction.
   */
  private async synthesizeMapReduce(
    userQuery: string,
    sections: [string, string][],
    historyBlock: string,
    scope?: CoverageScope,
    coverageMode = false,
    onProgress?: SynthesisProgress
  ): Promise<string> {
    const language = detectResponseLanguage(userQuery);
    const thai = language === "Thai";
    const labels = scope?.labels ?? {};
    const written = await this.writeCommunityParts(userQuery, sections, language, labels, onProgress);

    // A single block (no community markers): its part is the answer.
    if (written.length === 1 && (sections[0][0] === "all" || sections[0][0] === "unknown")) {
      return isNoInfo(written[0][1]) ? noInfoAnswer(thai) : written[0][1];
    }

    // Villages whose agent found nothing relevant get no section of their
    // own; they are named once at the end, with the communities in scope
    // that retrieval found nothing for.
    const parts = written.filter(([, t]) => !isNoInfo(t));
    const withData = new Set(sections.map(([cid]) => cid));
    const noData = [
      ...written.filter(([, t]) => isNoInfo(t)).map(([name]) => name),
      ...(coverageMode ? (scope?.communityIds ?? []).filter((id) => !withData.has(id)).map((id) => displayName(id, labels)) : []),
    ];
    if (!parts.length) return noInfoAnswer(thai);

    await onProgress?.({ stage: "overview", done: written.length, total: written.length });
    const overview = await this.writeOverview(userQuery, parts, language, historyBlock, noData, registryFacts(labels));

    const out: string[] = [];
    if (overview) out.push(overview.trim(), "");
    out.push(`## ${thai ? "รายละเอียดแต่ละชุมชน" : "Details by community"}`, "");
    for (const [name, text] of parts) out.push(`### ${name}`, "", stripLeadingHeading(text, name), "");
    if (noData.length) {
      out.push(
        thai
          ? `_ไม่พบข้อมูลในฐานความรู้สำหรับ: ${noData.join(", ")}_`
          : `_No information was found in the knowledge base for: ${noData.join(", ")}._`
      );
    }
    return out.join("\n").trim();
  }

  /**
   * One agent per community, MAP_CONCURRENCY at a time, each retried once.
   * A community whose call still fails keeps a raw excerpt, so it is never
   * dropped. Returns [display name, part] in the input order.
   */
  private async writeCommunityParts(
    userQuery: string,
    sections: [string, string][],
    language: string,
    labels: Record<string, string>,
    onProgress?: SynthesisProgress
  ): Promise<[string, string][]> {
    const llm = await this.getLLM();
    let done = 0;
    await onProgress?.({ stage: "communities", done, total: sections.length });
    return mapLimit(sections, MAP_CONCURRENCY, async ([cid, text]): Promise<[string, string]> => {
      const name = displayName(cid, labels);
      let part = "";
      try {
        const response = await withRetry(() =>
          llm.invoke([
            new SystemMessage({ content: COMMUNITY_PART_SYSTEM_PROMPT }),
            new HumanMessage({
              content:
                `**User's Question:** ${userQuery}\n\n` +
                `**Community:** ${name}\n\n` +
                `**This community's retrieved content:**\n\n${text}\n\n` +
                `Write this community's complete part of the answer, following your instructions exactly. ` +
                `Write it in ${language}, regardless of what language the retrieved content above is written in.`,
            }),
          ])
        );
        part = contentText(response.content);
      } catch (e) {
        console.error(`[Synthesizer] Part failed for community ${cid}, using an excerpt: ${e}`);
      }
      done++;
      await onProgress?.({ stage: "communities", done, total: sections.length });
      return [name, part || `(Excerpt of retrieved content)\n${text.slice(0, FAILED_SUMMARY_EXCERPT_CHARS)}`];
    });
  }

  /**
   * The opening of a multi-community answer: a direct answer and the
   * cross-community picture. It reads every community's part (trimmed
   * evenly if they are very long) but does not repeat them.
   */
  private async writeOverview(
    userQuery: string,
    parts: [string, string][],
    language: string,
    historyBlock: string,
    noData: string[],
    registry: string
  ): Promise<string> {
    const total = parts.reduce((n, [, t]) => n + t.length, 0);
    const cap = total > OVERVIEW_INPUT_MAX_CHARS ? Math.floor(OVERVIEW_INPUT_MAX_CHARS / parts.length) : Infinity;
    const body = parts.map(([name, t]) => `### ${name}\n${t.length > cap ? t.slice(0, cap) + "\n[...]" : t}`).join("\n\n");
    try {
      const llm = await this.getLLM();
      const response = await withRetry(() =>
        llm.invoke([
          new SystemMessage({ content: OVERVIEW_SYSTEM_PROMPT }),
          new HumanMessage({
            content:
              `${historyBlock ? historyBlock + "\n\n" : ""}**Question:** ${userQuery}\n\n` +
              (registry ? `**Registry (authoritative list of the communities in the knowledge base):** ${registry}\n\n` : "") +
              `**Each community's part of the answer (${parts.length}), shown to the reader after your opening:**\n\n${body}` +
              (noData.length ? `\n\n**Communities in scope with no information in the knowledge base:** ${noData.join("; ")}.` : "") +
              `\n\nWrite only the opening, following your instructions exactly. Respond in ${language}.`,
          }),
        ])
      );
      return contentText(response.content);
    } catch (e) {
      // The parts still answer the question; the opening is a bonus.
      console.error(`[Synthesizer] Overview failed, answering with the community parts only: ${e}`);
      return "";
    }
  }


  /**
   * Count retrieved items in the aggregator's community-grouped format —
   * non-blank lines under "## relationships" that aren't raw->canonical
   * link lines or sub-headings.
   */
  private static countResults(content: string): number {
    if (!content.trim()) return 0;

    let count = 0;
    let inRelationships = false;
    for (const line of content.split("\n")) {
      const stripped = line.trim();
      if (stripped.startsWith("## relationships")) {
        inRelationships = true;
        continue;
      }
      if (stripped.startsWith("## ") || stripped.startsWith("# ")) {
        inRelationships = false;
        continue;
      }
      if (inRelationships && stripped && !stripped.includes("-> (linked) ->")) {
        count++;
      }
    }
    return count;
  }

  /** Assess the quality of synthesized answer. */
  private static assessQuality(answer: string, noResults: boolean): string {
    if (noResults) {
      return "no_data";
    }

    if (!answer || answer.length < 50) {
      return "poor";
    }

    const hasEvidence = [
      "according to", "based on", "found in", "shows that", "indicates",
    ].some((keyword) => answer.toLowerCase().includes(keyword));

    const hasDetail = answer.length > 200;

    const hasStructure = ["**", "##", "1.", "2.", "-", "•"].some((marker) =>
      answer.includes(marker)
    );

    const qualityScore = (hasEvidence ? 1 : 0) + (hasDetail ? 1 : 0) + (hasStructure ? 1 : 0);

    if (qualityScore >= 3) return "high";
    if (qualityScore >= 2) return "medium";
    return "basic";
  }
}

export default SynthesizerAgent;

/** "Label (id)" when a label exists, else the id. */
/**
 * A community's name for headings: the registry label's first part
 * ("บ้านปูคาใต้ (หมู่ 6)" from "บ้านปูคาใต้ (หมู่ 6), ต.X, อ.Y, จ.Z"),
 * else a readable form of the internal id ("หมู่-6_village6" -> "หมู่ 6").
 */
export function displayName(id: string, labels: Record<string, string>): string {
  const label = labels[id];
  if (label && label !== id) return label.split(",")[0].trim();
  const moo = /(?:หมู่|moo)\D{0,3}(\d+)/i.exec(id);
  if (moo) return `หมู่ ${parseInt(moo[1], 10)}`;
  return id.replace(/[_-]+/g, " ").trim() || id;
}

/** All registry communities, with their locations, for the opening. */
function registryFacts(labels: Record<string, string>): string {
  const all = Object.values(labels).filter(Boolean);
  return all.length ? `${all.length} communities: ${all.join("; ")}.` : "";
}

const NO_INFO = "NO_RELEVANT_INFORMATION";
function isNoInfo(text: string): boolean {
  return text.replace(/[\s*_`.]/g, "").toUpperCase() === NO_INFO.replace(/_/g, "") || text.trim() === NO_INFO;
}

function noInfoAnswer(thai: boolean): string {
  return thai
    ? "ไม่พบข้อมูลที่เกี่ยวข้องกับคำถามนี้ในฐานความรู้"
    : "The knowledge base has no information about this question.";
}

/** Text of a model reply, whether a string or content blocks. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === "string" ? c : c && typeof c === "object" && "text" in c && typeof c.text === "string" ? c.text : ""))
      .join("")
      .trim();
  }
  return "";
}

/** Try once more after a short pause (rate limits, a dropped connection). */
export async function withRetry<T>(fn: () => Promise<T>, waitMs = 1500): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    await new Promise((r) => setTimeout(r, waitMs));
    return fn().catch((e2) => {
      throw e2 ?? e;
    });
  }
}


/** Drop a heading or bold line repeating the community's name at the top of its part. */
export function stripLeadingHeading(text: string, name: string): string {
  const lines = text.trim().split("\n");
  const first = (lines[0] || "").replace(/^#+\s*|\*\*/g, "").trim();
  const bare = name.replace(/\s*\(.*\)$/, "").trim();
  if (lines.length > 1 && first && (first === name || first === bare || /^#{1,6}\s/.test(lines[0]))) {
    return lines.slice(1).join("\n").trim();
  }
  return text.trim();
}
