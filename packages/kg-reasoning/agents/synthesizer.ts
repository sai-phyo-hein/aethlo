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
import { chunk, mapLimit, missingCommunities } from "./coverage";
import type { ChatTurn } from "../workflows/state";

const MAP_REDUCE_COMMUNITY_THRESHOLD = 3;

// Coverage-safe map-reduce (see coverage.ts):
// - at most MAP_CONCURRENCY community summaries run at once, each retried
//   once; a community whose summary still fails keeps a raw excerpt, so it
//   is never dropped from the answer;
// - above REDUCE_GROUP_SIZE communities (or REDUCE_MAX_CHARS of summaries)
//   the summaries are first merged in groups that keep one entry per
//   community, then the final answer is written from those;
// - the final answer is checked for every community in scope, and repaired
//   once if any is missing.
const MAP_CONCURRENCY = 6;
const REDUCE_GROUP_SIZE = 10;
const REDUCE_MAX_CHARS = 120_000;
const FAILED_SUMMARY_EXCERPT_CHARS = 3_000;

/** Communities a question must cover, with their display names. */
export interface CoverageScope {
  communityIds: string[];
  labels: Record<string, string>;
}

const GROUP_MERGE_SYSTEM_PROMPT = `You merge several per-community summaries into one shorter block, as an intermediate step of a larger multi-community answer. You are not writing the final answer.

Rules:
- Keep EVERY community as its own entry, under a heading with its exact name as given. Never merge two communities into one entry and never leave one out, even if it has no relevant information (then say so in one line).
- Keep every fact, figure, name and relationship that bears on the question. Shorten wording, not content.
- Do not compare communities, conclude or recommend; that happens later.
- Write in the language the calling instruction specifies.`;

const COVERAGE_REPAIR_SYSTEM_PROMPT = `You are fixing an answer that left out some communities the question was about. You get the question, the current answer, and the summaries of the missing communities.

Return the COMPLETE corrected answer: the current answer with the missing communities worked in where they belong (in a comparison, table or ranking, add them there; otherwise add a short part for each). Keep everything else in the answer as it is. Name each community as given. If a community's summary says nothing relevant was found, say that briefly for it. Do not mention that the answer was corrected.
Write in the language the calling instruction specifies.`;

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
function trimChatHistory(history: ChatTurn[]): ChatTurn[] {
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

function formatChatHistory(history?: ChatTurn[]): string {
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

const COMMUNITY_SUMMARY_SYSTEM_PROMPT = `You are summarizing ONE community's (village/group's) retrieved knowledge-graph content, as one step of a larger multi-community answer. Your summary will be combined with other communities' summaries later — you are not writing the final answer, so do not address the user directly or write introductions/conclusions framed as a complete response.

## Your Job

Read this ONE community's relationships, raw->canonical name links, and reference content,
then write a dense, complete summary of everything in it that's relevant to the user's
question. Treat this as compression, not selection — the goal is to preserve every fact,
name, number, and connection that bears on the question, just stated efficiently, not to
decide which facts are "important enough" to keep and discard the rest.

The raw->canonical links matter for connecting reference content to relationships: a raw
name is the exact surface form that appears verbatim in the reference content passages, while
the matching canonical name is what the relationship lines use. When a passage mentions a raw
name, treat it as supporting detail for whatever relationships involve that same name's
canonical form — don't summarize the passage and the relationship as if they were unconnected.

## What To Preserve

- Every named entity (person, group, organization, place) and what role/relationship it has
- Every relationship's substance (what connects to what, and how) — translate graph jargon
  (predicates, canonical IDs) into plain language as you go, the same as a full answer would
- Any attribute, strength, or timing detail attached to a relationship (the "| weight: ...",
  "| temporal_link: ..." style annotations) — these are real signal, not metadata to drop
- Specific facts and figures from the reference content (the actual source passages) — these
  often contain nuance, exact wording, or numbers the relationship lines alone compress away
- If this community has little or no relevant content, say that explicitly and briefly —
  "no relevant information found for this community" is itself a useful, complete summary,
  not a failure to summarize

## What NOT To Do

- Do not write a conclusion, recommendation, or comparison to other communities — you don't
  have visibility into other communities' content, and that synthesis happens in a later step
- Do not pad with generic framing ("This community shows...", "In summary..."); every line
  should carry information
- Do not mention graph/database mechanics (nodes, edges, canonical IDs, "the aggregator")

## Language Rule

**Write this summary in the language the calling instruction specifies — not necessarily
the language of the retrieved content above.** The content you're summarizing is very
often in a different language than the question (e.g. Thai source content for an English
question) — that is normal and expected, and is NOT a signal to summarize in the content's
language. Follow the explicit language instruction given to you for this call.`;

const COMBINE_SUMMARIES_SYSTEM_PROMPT = `You are a Knowledge Answer Synthesizer. You will receive per-community summaries — each one already a dense compression of that community's retrieved knowledge-graph content — and must combine them into ONE full, complete answer to the user's original question.

## Core Rule

Write for a human reader who knows nothing about graphs or about how these summaries were
produced. Never mention "summaries", "communities" as a technical concept, canonical IDs, or
any retrieval/pipeline mechanics — refer to villages/groups by their actual names/identities
as the content does.

## If Prior Conversation Is Included

You may also be given a "Conversation Summary" and/or "Recent Conversation" block. These exist
ONLY to resolve what the CURRENT question is referring to (words like "it", "that", "the
above"). They are NOT a source of facts — never answer using something said in an earlier turn
instead of the per-community summaries below. The summaries are authoritative for what
currently exists; prior conversation only helps you understand what's being asked.

## CRITICAL: No Results = No Answer

If every per-community summary states no relevant information was found, you MUST state
plainly that the knowledge graph has no information about the requested topic. Do not invent
information to fill the gap.

## How To Combine

1. **Read every summary fully** before writing anything — the question may need information
   from several communities, not just the first one.
2. **Answer completely, not minimally.** Include every fact and connection from the summaries
   that bears on the question, across every relevant community — a full answer is the default.
3. **If the question is comparative** ("compare X and Y", "how do they differ"), structure the
   answer to actually compare — explicitly note similarities AND differences across
   communities, not just a list of separate per-community descriptions stitched together.
   A community with little/no information is itself part of the comparison ("village 4 has no
   recorded health program, unlike villages 1-3") — say so rather than omitting it.
4. **Reason and propose solutions when warranted** — the same as a normal answer would: if the
   question asks why something happens or what should be done, use the combined retrieved
   content as the grounded foundation, then apply your own reasoning to explain or propose,
   without inventing problems that aren't present in the summaries.
5. **Stay grounded.** Every claim about what exists or happened must trace back to the
   summaries. Your own reasoning connects and extends those facts; it doesn't replace them.

## Output Format

- Write the complete answer — as long as it needs to be to cover everything relevant across
  all communities. Do not artificially shorten it.
- Structure it for readability (headers, lists, a comparison table if that suits the
  question) — multi-community answers usually benefit from clear structure.
- Do not include sections titled "Limitations", "Data Sources", "Strategies", "Confidence
  Level", or other meta-commentary about the retrieval process itself.

## Language Rule

**Always respond in the same language as the user's original question, exactly as stated in the explicit language instruction given to you for this call.** Per-community summaries should already be in that language, but if any individual summary drifted into a different one, do not mirror it — the question's language always wins over a summary's.`;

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
    coverage?: CoverageScope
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
      answer = await this.synthesizeMapReduce(userQuery, effectiveSections, historyBlock, coverageMode ? coverage : undefined);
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
   * Map-reduce path: summarize each community's section in parallel
   * (map), then combine those summaries into the full answer with one
   * final LLM call (reduce). Language is detected once and passed
   * explicitly into both steps.
   */
  private async synthesizeMapReduce(
    userQuery: string,
    sections: [string, string][],
    historyBlock: string,
    coverage?: CoverageScope
  ): Promise<string> {
    const language = detectResponseLanguage(userQuery);
    const labels = coverage?.labels ?? {};
    const summaries = await this.summarizeCommunitiesParallel(userQuery, sections, language);

    // Communities in scope that retrieval found nothing for: told to the
    // final step so the answer says so, instead of silently skipping them.
    const withData = new Set(sections.map(([cid]) => cid));
    const noData = (coverage?.communityIds ?? []).filter((id) => !withData.has(id));

    const reduced = await this.reduceInGroups(userQuery, summaries, language, labels);
    let answer = await this.combineSummaries(userQuery, reduced, language, historyBlock, {
      mustCover: coverage ? sections.map(([cid]) => displayName(cid, labels)) : [],
      noData: noData.map((id) => displayName(id, labels)),
    });

    if (coverage) {
      const missing = missingCommunities(answer, Array.from(withData).filter((id) => id !== "all" && id !== "unknown"), labels);
      if (missing.length) {
        console.warn(`[Synthesizer] Answer left out ${missing.length} communit(ies): ${missing.join(", ")} — repairing`);
        answer = await this.repairCoverage(userQuery, answer, summaries.filter(([cid]) => missing.includes(cid)), language, labels);
      }
    }
    return answer;
  }

  /**
   * Many communities: merge summaries in groups (one entry per community
   * kept) until they fit one final call. Returns [heading, text] pairs.
   */
  private async reduceInGroups(
    userQuery: string,
    summaries: [string, string][],
    language: string,
    labels: Record<string, string>
  ): Promise<[string, string][]> {
    let blocks: [string, string][] = summaries.map(([cid, text]) => [displayName(cid, labels), text]);
    const size = (b: [string, string][]) => b.reduce((n, [, t]) => n + t.length, 0);
    let round = 0;
    while ((blocks.length > REDUCE_GROUP_SIZE || size(blocks) > REDUCE_MAX_CHARS) && blocks.length > 1 && round < 3) {
      round++;
      const groups = chunk(blocks, REDUCE_GROUP_SIZE);
      console.log(`[Synthesizer] Reduce round ${round}: ${blocks.length} blocks -> ${groups.length} groups`);
      const llm = await this.getLLM();
      blocks = await mapLimit(groups, MAP_CONCURRENCY, async (group, gi): Promise<[string, string]> => {
        const names = group.map(([h]) => h);
        const body = group.map(([h, t]) => `### ${h}\n${t}`).join("\n\n");
        try {
          const response = await withRetry(() => llm.invoke([
            new SystemMessage({ content: GROUP_MERGE_SYSTEM_PROMPT }),
            new HumanMessage({
              content:
                `**User's Question:** ${userQuery}\n\n**Summaries (${names.length} communities: ${names.join("; ")}):**\n\n${body}\n\n` +
                `Merge these, keeping one entry per community. Write in ${language}.`,
            }),
          ]));
          const text = contentText(response.content);
          if (text) return [`Group ${round}.${gi + 1} (${names.join("; ")})`, text];
        } catch (e) {
          console.error(`[Synthesizer] Group merge failed, passing the group through unmerged: ${e}`);
        }
        return [`Group ${round}.${gi + 1}`, body];
      });
    }
    return blocks;
  }

  /** One repair call that adds the missing communities; falls back to appending them. */
  private async repairCoverage(
    userQuery: string,
    answer: string,
    missing: [string, string][],
    language: string,
    labels: Record<string, string>
  ): Promise<string> {
    const missingBlock = missing.map(([cid, t]) => `### ${displayName(cid, labels)}\n${t}`).join("\n\n");
    try {
      const llm = await this.getLLM();
      const response = await llm.invoke([
        new SystemMessage({ content: COVERAGE_REPAIR_SYSTEM_PROMPT }),
        new HumanMessage({
          content:
            `**Question:** ${userQuery}\n\n**Current answer:**\n\n${answer}\n\n` +
            `**Summaries of the communities it left out:**\n\n${missingBlock}\n\n` +
            `Return the complete corrected answer in ${language}.`,
        }),
      ]);
      const fixed = contentText(response.content);
      if (fixed && fixed.length >= answer.length * 0.8) return fixed;
    } catch (e) {
      console.error(`[Synthesizer] Coverage repair failed, appending the missing communities: ${e}`);
    }
    const lines = missing.map(([cid, t]) => `- **${displayName(cid, labels)}**: ${firstSentence(t)}`);
    return `${answer}\n\n${lines.join("\n")}`;
  }

  /**
   * Run one LLM call per community section, in parallel via Promise.all —
   * mirroring the Python version's ThreadPoolExecutor pattern for the
   * same independent I/O-bound work. Promise.all preserves input order in
   * its output array regardless of completion order. Chat history is
   * intentionally NOT passed into these calls.
   */
  private async summarizeCommunitiesParallel(
    userQuery: string,
    sections: [string, string][],
    language: string
  ): Promise<[string, string][]> {
    const llm = await this.getLLM();

    const summarizeOneOnce = async ([communityId, sectionText]: [string, string]): Promise<[string, string]> => {
      const messages = [
        new SystemMessage({ content: COMMUNITY_SUMMARY_SYSTEM_PROMPT }),
        new HumanMessage({
          content:
            `**User's Question:** ${userQuery}\n\n` +
            `**This community's retrieved content:**\n\n${sectionText}\n\n` +
            `Summarize everything in this community's content that's relevant to the question, ` +
            `following your instructions exactly. Write the summary in ${language}, regardless of ` +
            `what language the retrieved content above is written in.`,
        }),
      ];
      const response = await llm.invoke(messages);
      return [communityId, contentText(response.content)];
    };

    // Bounded concurrency, one retry, and never drop a community: if its
    // summary still fails (or comes back empty), pass a raw excerpt on.
    return mapLimit(sections, MAP_CONCURRENCY, async (section): Promise<[string, string]> => {
      try {
        const [cid, summary] = await withRetry(() => summarizeOneOnce(section));
        if (summary) return [cid, summary];
      } catch (e) {
        console.error(`[Synthesizer] Summary failed for community ${section[0]}, using an excerpt: ${e}`);
      }
      return [section[0], `(Excerpt of retrieved content; not summarized)\n${section[1].slice(0, FAILED_SUMMARY_EXCERPT_CHARS)}`];
    });
  }

  /**
   * Final reduce step: combine all per-community summaries into one full
   * answer. Single LLM call — its input is the SUM of summaries, not raw
   * content, so it stays bounded regardless of community count.
   */
  private async combineSummaries(
    userQuery: string,
    summaries: [string, string][],
    language: string,
    historyBlock: string,
    scope: { mustCover: string[]; noData: string[] } = { mustCover: [], noData: [] }
  ): Promise<string> {
    const summaryBlock = summaries
      .map(([cid, summary]) => `### Community: ${cid}\n${summary}`)
      .join("\n\n");
    const scopeBlock =
      (scope.mustCover.length
        ? `\n\n**Communities this answer must cover (${scope.mustCover.length}), each by name:** ${scope.mustCover.join("; ")}.` +
          ` In a comparison or ranking, include every one of them.`
        : "") +
      (scope.noData.length
        ? `\n\n**Communities in scope with no information in the knowledge base:** ${scope.noData.join("; ")}.` +
          ` Say briefly that nothing was found for them; do not guess.`
        : "");

    const llm = await this.getLLM();
    const messages = [
      new SystemMessage({ content: COMBINE_SUMMARIES_SYSTEM_PROMPT }),
      new HumanMessage({
        content:
          `${historyBlock ? historyBlock + "\n\n" : ""}**Question:** ${userQuery}\n\n` +
          `**Per-community summaries:**\n\n${summaryBlock}${scopeBlock}\n\n` +
          `Combine these into one full, complete answer to the question above, ` +
          `following the system instructions exactly. Respond in ${language}.`,
      }),
    ];
    const response = await withRetry(() => llm.invoke(messages));
    return contentText(response.content);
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
function displayName(id: string, labels: Record<string, string>): string {
  const label = labels[id];
  return label && label !== id ? `${label} (${id})` : id;
}

/** Text of a model reply, whether a string or content blocks. */
function contentText(content: unknown): string {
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
async function withRetry<T>(fn: () => Promise<T>, waitMs = 1500): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    await new Promise((r) => setTimeout(r, waitMs));
    return fn().catch((e2) => {
      throw e2 ?? e;
    });
  }
}

function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const m = flat.match(/^(.{20,300}?[.!?。])\s/);
  return m ? m[1] : flat.slice(0, 300);
}
