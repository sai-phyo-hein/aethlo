/**
 * Orchestrator agent for multi-agent reasoning system.
 *
 * TS port of orchestrator.py.
 *
 * STRATEGY (exact, per spec): based on the preprocessor's filtered entities
 * and predicates, build graph query strategies using ONLY three tools:
 *   - graph_hop          ("neighborhoods" — 1-hop expansion from entities)
 *   - find_paths         ("path between"  — shortest paths between 2+ entities)
 *   - community_explore  ("large communities" — fallback when there are NO
 *                          filtered entities AND NO filtered predicates at all)
 *
 * Branch selection is DETERMINISTIC TypeScript, not an LLM judgment call —
 * it's a strict count-based rule:
 *   - 0 or 1 filtered entity            -> graph_hop only (falls through to
 *                                           community_explore if there are also
 *                                           no predicates at all to anchor on)
 *   - 2+ filtered entities              -> BOTH graph_hop AND find_paths, as
 *                                           two separate worker_specs
 *   - 0 filtered entities AND 0 filtered predicates -> community_explore only
 *
 * Once the branch(es) are chosen, a SINGLE LLM call decides PARAMETERS
 * within those branches (graph_hop depth, find_paths depth/limit, which
 * predicate_ids to use as a relationship-type filter, limits) — the LLM is
 * never asked to pick the tool, only to tune it.
 *
 * search_evidence, direct, fetch_chunks, surround_chunks, fetch_s3_chunks,
 * and surround_s3_chunks are REMOVED from the orchestrator's vocabulary
 * entirely. The preprocessor's S3 fetch step already retrieves chunk text
 * directly, so the orchestrator has no chunk-level retrieval to plan; its
 * only job is graph topology strategy.
 *
 * The original ReAct-based analyzeAndPlan (no-preprocessor fallback) is
 * kept for when the preprocessor fails entirely — it still needs to call
 * Qdrant lookup tools itself in that case, since there are no filtered
 * entities yet to branch on. It is ALSO restricted to the same trichotomy
 * (see buildComprehensiveStrategies / validateReactStrategies).
 *
 * BUG FOUND IN PYTHON SOURCE, FIXED HERE: orchestrator.py's prompt JSON
 * examples use double braces (Python's .format()-escaping convention),
 * but the prompts are used directly as SystemMessage/HumanMessage content
 * — never passed through .format() — so the LLM is literally shown double
 * braces in its example JSON. This TS port uses clean single braces in
 * every prompt's example JSON. The Python source should get the same fix.
 */

import { getReasoningLLM } from "../utils/model-setup";
import { ChatOpenAI } from "@langchain/openai";
import { createAgent } from "langchain";
import { HumanMessage, AIMessage, ToolMessage, BaseMessage, SystemMessage } from "@langchain/core/messages";
import * as fs from "fs";
import * as path from "path";

import {
  getCanonicalEntities,
  getCanonicalPredicates,
  getCommunityMetadata,
  getLabelsByGroup,
  getEntitiesByLabels,
  getAllCommunityIds,
} from "./tools/qdrant-tools";
import { getCommunitiesFromRelationshipsTool, getTopConnectedNodesTool } from "./tools/neo4j-tools";
import type { ChatTurn } from "../workflows/state";

// ---------------------------------------------------------------------------
// Fixed tool vocabulary the orchestrator may emit specs for — exactly the
// three tools the strategy calls for. Keep this in sync with TOOL_MAP in
// worker.ts, which only defines executors for these three (plus their
// legacy "approach"-string aliases for the ReAct fallback path).
// ---------------------------------------------------------------------------
const VALID_TOOLS = new Set(["graph_hop", "find_paths", "community_explore", "predicate_scan"]);

/**
 * Render compact prior turns as a labelled context block.
 * Injected into prompts ONLY to resolve references in the current question
 * ("it", "that", "the above") — never to re-answer old turns.
 */
function formatChatHistory(history?: ChatTurn[]): string {
  if (!history || history.length === 0) return "";
  const lines = history
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content}`)
    .join("\n");
  return `## Prior Conversation (use ONLY to resolve references in the current question — do not re-answer old turns)
${lines}`;
}

// ---------------------------------------------------------------------------
// ReAct fallback prompt — used only when the preprocessor pipeline failed
// entirely and the orchestrator must resolve canonical IDs itself via tool
// calls.
// ---------------------------------------------------------------------------
const ORCHESTRATOR_SYSTEM_PROMPT = `You are an Orchestrator Agent for a knowledge graph reasoning system.

Your role is to:
1. Analyze the user's question to identify key entities, relationships, and concepts
2. Use Qdrant tools to find canonical IDs for entities and predicates
3. Check community metadata to understand how the graph is organized
4. Plan strategies that could answer the question, using ONLY the three approaches below

## Available Tools

You have access to these tools:
- get_canonical_entities: Find canonical entity IDs from entity_registry
- get_canonical_predicates: Find canonical predicate IDs from predicate_registry
- get_community_metadata: Get information about graph communities
- get_labels_by_group: Get labels filtered by label group (e.g., "Community", "Person")
- get_entities_by_labels: Get entities filtered by specific label names
- get_all_community_ids: Get list of all available community IDs in the graph
- get_top_connected_nodes: Get the 20 most connected nodes in the graph
- get_community_ids_from_relationships: Get actual community IDs from Neo4j relationship properties

## Qdrant Payload Schema

Both entity_registry and predicate_registry points have the following payload fields:
- **canonical_id** (uuid): Use this UUID as the stable identifier when building strategies
- **name** (keyword): Human-readable canonical name; use this for display and keyword filtering
- **evidence_quote** / **evidence_quote_en**: the original source sentence (and its English
  translation) the entity/predicate was extracted from — already present on the SAME point,
  surfaced under the \`metadata\` field of get_canonical_entities/get_canonical_predicates
  results. There is no separate evidence-search tool and none is needed: if you need to see
  the source text behind a canonical entity/predicate, read it directly off the result you
  already have from those two tools, not a fresh search.

When interpreting tool results, always extract \`canonical_id\` (not any other ID field) for use
in strategy \`canonical_ids\`, and use \`name\` when you need a human-readable label.

## Query Strategy Planning

For each strategy, specify:
- **name**: Short descriptive name (e.g., "entity_neighborhood", "entity_path_search")
- **description**: What this strategy aims to find
- **approach**: MUST be exactly one of: "expansion" (neighborhoods), "path" (path between
  entities), or "community_exploration" (large communities fallback) — no other value is valid
- **canonical_ids**: Relevant entity/predicate canonical IDs to use
- **community_ids**: Relevant community IDs to filter by (if applicable)
- **parameters**: depth, limit, and predicate_properties (see below) — NOT relationship_types
  filters or anything resembling a direct-lookup strategy

## Strategy Types — EXACTLY These Four, Nothing Else

Use this strict rule based on entity and predicate counts:
1. **0 entities AND 0 predicates**: emit ONLY community_exploration — query all relationships
   filtered by community_id, no anchor exists.
2. **0 entities AND predicates exist**: emit ONLY predicate_scan — no entity anchor to hop
   from, scan by predicate type instead.
3. **1 entity (any predicate count)**: emit graph_hop; ALSO emit predicate_scan if predicates exist.
4. **2+ entities (any predicate count)**: emit graph_hop AND find_paths; ALSO emit predicate_scan
   if predicates exist.

Do NOT emit a "direct" triple-lookup strategy or any strategy whose approach is not one of
"expansion", "path", "community_exploration". This is a strict restriction, not a preference
— strategies of any other shape will be discarded downstream.

## Predicate Properties

Relationships in this graph carry attributes inconsistently — causal weight/strength,
temporal markers, or other attributes on some edges and not others. Whatever you set, the
worker returns ALL properties that actually exist on each matched edge regardless — but
include a \`predicate_properties\` list in \`parameters\` naming which property KINDS would be
meaningful for this specific question (e.g. "weight", "causal_strength", "temporal_link",
"date", "duration" — whatever the question implies matters), so the aggregator knows which
returned properties are signal versus noise for this question. Leave it empty only if the
question is purely about connectivity, with no notion of strength or timing.

## Community-Based Query Filtering

**IMPORTANT**: If the user's query is community-based (mentions specific village, "moo"/"หมู่", sub-district, or location):

1. **Get available community IDs**: FIRST call \`get_community_ids_from_relationships()\` to see what community IDs exist in Neo4j relationships
2. **Match the query to a community_id**: Match the user's query to available community IDs (e.g., "หมู่ 1" might match "หมู่ 1_village" or similar)
3. Include the matched \`community_id\` in every strategy's \`community_ids\` list, regardless of which of the three approaches you're using

**Neo4j Relationship Structure**:
- Relationships (predicates) have a \`community_id\` property
- Example: \`(subject)-[r]->(object)\` where \`r.community_id = "หมู่ 1_village"\`
- Worker agents will filter relationships using: \`WHERE r.community_id IN $community_ids\`

## Fallback When No Entities or Predicates Are Found

If get_canonical_entities and get_canonical_predicates return no matches, and there is also
no community_id to filter by: call get_top_connected_nodes to retrieve the 20 most connected
nodes, treat their canonical_ids as the seed entities, and apply rule 2 or 3 above based on
how many you end up with. Do NOT emit a bare "fallback_query" with empty canonical_ids and no
community_ids.

## Important Notes

- Edges in the graph can be differentiated by community_id in their metadata
- Use community_metadata_registry to understand which communities might be relevant
- Apply the strict entity-count rule above — do not add extra strategies beyond what it calls for
- Each strategy should be distinct and offer a different perspective

Output your final plan as a structured JSON object with a "strategies" list.`;

// ---------------------------------------------------------------------------
// Primary path prompt — branch selection (which tool(s) fire) is decided
// in TypeScript BEFORE this prompt runs (see selectBranches/planPerCommunity).
// This prompt only tunes PARAMETERS within the already-chosen branch(es).
// ---------------------------------------------------------------------------
const ORCHESTRATOR_SPEC_PROMPT = `You are an Orchestrator Agent for a knowledge graph reasoning system.

A pre-processor has already resolved canonical entity IDs and predicate IDs from the
evidence, GROUPED BY COMMUNITY, and a branch-selection step (pure code, already done —
not your job) has already decided, FOR EACH COMMUNITY INDEPENDENTLY, which tool(s) will
run: graph_hop ("neighborhoods"), find_paths ("path between"), community_explore
("large communities" fallback), and/or predicate_scan ("predicate-anchored relationships").
You will NOT see any other tool, and you must NOT invent one.

Your ONLY job here is to tune PARAMETERS for the worker_spec(s) already chosen for you —
you do not choose which tools run, and you do not choose which community a spec applies
to; both decisions are final and listed below per community section.

## Why Communities Are Separated

When a question compares 2+ communities (e.g. "compare village 1 and village 2"), each
community got its OWN branch decision using ONLY that community's own entities/predicates
— never a combined pool. This is deliberate: it stops one community's denser graph
connections from crowding out another's in a shared query. You must preserve this
separation. A spec built for community A's branch uses ONLY community A's entity_ids/
predicate_ids and ONLY community A's ID in its own "community_ids" field — never blend
two communities into one spec, even when they share the same branch name.

## Two Parallel ID Systems — Do Not Mix Them

- **Canonical (refined) names/IDs** — live in Neo4j and the entity_registry/predicate_registry
  Qdrant collections. Example: canonical name "Water User Group", predicate "IMPACT_ON".
- **Raw (extracted) names** — live ONLY in evidence_registry, not used by any tool you can
  emit specs for (graph_hop/find_paths/community_explore are Neo4j-only, canonical IDs only).

You will only ever see canonical entity_ids/predicate_ids in context — never raw names —
since none of your three tools touch evidence_registry.

## Pre-Processed Context (already resolved — do not re-resolve)

For each community listed below, you'll see:
- **Entity Canonical IDs**: UUIDs with canonical names and match scores, scoped to THIS community
- **Predicate Canonical IDs**: same, scoped to THIS community — pay attention to the
  canonical NAME of each predicate, since it often hints at what kind of property that
  relationship type tends to carry (e.g. "IMPACT_ON"/"CAUSES" plausibly carries a
  causal-strength/weight property; a predicate involving dates/duration plausibly carries
  a temporal property)
- **Branches already selected for THIS community**: the fixed list of tool(s) you must
  emit exactly one worker_spec for, each scoped to ONLY this community's IDs above

## Parameters You Decide, Per (Community, Branch) Pair

### graph_hop ("neighborhoods")
- \`depth\`: FIXED by entity count — do not change this value:
  - Exactly 1 entity in this community's section: depth MUST be 4
  - 2+ entities in this community's section: depth MUST be 2
  These are hard rules, not defaults. Do not deviate based on the question wording.
- \`limit\`: how many relationships to return (default 50; raise for broad exploratory
  questions, lower for narrow ones). When comparing communities, keep limits comparable
  across communities unless the question itself implies one needs deeper coverage.
- \`relationship_types\`: leave empty unless predicate_ids strongly suggest the question
  only cares about specific relationship types

### find_paths ("path between")
- \`depth\`: max path length, 2-4. Use the question's apparent complexity — "how is X
  connected to Y" is usually depth 3; "is X directly linked to Y" can be depth 2
- \`limit\`: how many distinct paths to return (default 20)

### community_explore ("large communities" fallback)
- \`limit\`: how many relationships to return (default 100, since this branch only fires
  when there's no entity/predicate anchor to narrow the search for that community)

### predicate_scan ("predicate-anchored relationships")
- \`limit\`: how many relationships to return (default 50). Raise for broad predicates
  that are likely common in the graph; lower for narrow/specific ones.

## Predicate Properties — Required For Every Spec

Relationships in this graph carry attributes inconsistently: some edges have a causal
weight/strength property, some have a temporal marker (when something happened or how
long it lasted), some have neither, some may have other attributes entirely. The worker
will return WHATEVER properties actually exist on each matched edge regardless of what
you write here — but you must still name, in a \`predicate_properties\` list inside
\`parameters\`, which property KINDS this question's answer would benefit from, so the
aggregator downstream knows which returned properties are meaningful signal for THIS
question versus incidental noise. This applies per spec, the same way regardless of which
community the spec belongs to — the question's own intent (not the community) determines
what property kinds matter.

Think about the question itself: does it ask "how strongly does X affect Y" (→ name a
causal/weight-style property), "when did X happen" or "how long did X last" (→ name a
temporal-style property), or something else entirely attribute-based? Name your best
guess at the property key(s) a relevant edge would use — you do not know the exact field
names in advance, so list plausible ones (e.g. "weight", "causal_strength", "temporal_link",
"date", "duration" — whatever fits the question) rather than leaving this empty by default.
Only leave \`predicate_properties\` empty if the question is purely about which things are
connected, with no notion of strength, timing, or other attribute mattering at all.

## Output Format

Return ONLY this JSON object, no prose, no markdown fence labels beyond the fence itself.
Emit EXACTLY one worker_spec per (community, branch) pair listed across all community
sections above — do not add specs for pairs not listed, do not omit specs for pairs that
are listed, do not merge two communities' specs into one even for the same branch name.

\`\`\`json
{
  "query_type": "<from context>",
  "entities_found": ["<entity UUIDs from context>"],
  "predicates_found": ["<predicate UUIDs from context>"],
  "communities_identified": ["<community IDs from context>"],
  "worker_specs": [
    {
      "tool": "graph_hop",
      "name": "entity_neighborhood_<community_id>",
      "entity_ids": ["<uuid from THIS community's section only>"],
      "predicate_ids": [],
      "chunk_ids": [],
      "community_ids": ["<THIS community's ID only — exactly one>"],
      "parameters": {
        "depth": 2,
        "limit": 50,
        "predicate_properties": ["causal_strength", "temporal_link"]
      }
    }
  ]
}
\`\`\`

Every worker_spec MUST have a "tool" field whose value is one of: graph_hop, find_paths,
community_explore — exactly matching one of the branches already selected for that spec's
community, no other tool name is valid. Every worker_spec's "community_ids" field must
contain exactly the one community_id its entity_ids/predicate_ids were scoped to (or be
empty only for the single/ungrouped case where no community section showed an ID). Use
actual UUIDs from the context block, never placeholder text. Every worker_spec's
\`parameters\` MUST include a \`predicate_properties\` key (an array, possibly empty per the
rule above).`;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface StrategyParameters {
  limit?: number;
  depth?: number;
  predicate_properties?: string[];
  [key: string]: any;
}

interface CanonicalIds {
  entities: string[];
  predicates: string[];
}

interface Strategy {
  name: string;
  description?: string;
  approach?: string; // legacy ReAct-path strategies
  tool?: string; // new spec-path worker_specs
  canonicalIds?: CanonicalIds;
  canonical_ids?: CanonicalIds;
  entity_ids?: string[];
  predicate_ids?: string[];
  chunk_ids?: string[];
  communityIds?: string[];
  community_ids?: string[];
  parameters: StrategyParameters;
}

interface OrchestratorPlan {
  queryType?: string;
  entitiesFound: string[];
  predicatesFound: string[];
  communitiesIdentified: string[];
  strategies: Strategy[];
  resolutionMethod?: string;
  rawOutput?: string;
  userQuery?: string;
  labelGroupsUsed?: string[];
  labelsSelected?: string[];
}

interface IntermediateStep {
  action: any;
  observation: string;
}

interface CommunityPlan {
  community_id: string | null;
  entity_ids: string[];
  predicate_ids: string[];
  branches: string[];
}

// ---------------------------------------------------------------------------
// OrchestratorAgent
// ---------------------------------------------------------------------------

export class OrchestratorAgent {
  llmProvider: string;
  llmModel: string;
  temperature: number;
  llm: ChatOpenAI | null = null;
  tools: any[] = [];
  agent: any = null;

  constructor(
    llmProvider: string = "openai",
    llmModel: string = "gpt-4",
    temperature: number = 0.1
  ) {
    this.llmProvider = llmProvider;
    this.llmModel = llmModel;
    this.temperature = temperature;
  }

  /**
   * Initialize the orchestrator agent with tools and agent executor.
   * Tools are for the ReAct fallback path ONLY (no-preprocessor case). No
   * separate evidence-search/lookup tool: evidence_quote and
   * evidence_quote_en already live directly on each entity_registry/
   * predicate_registry point's own payload, surfaced under the metadata
   * field of getCanonicalEntities/getCanonicalPredicates — there is no
   * other place to "look back" the evidence from, and no separate
   * evidence_registry vector search is needed or correct here.
   */
  async initialize(): Promise<void> {
    try {
      this.llm = await getReasoningLLM(this.llmProvider, this.llmModel, this.temperature);

      this.tools = [
        getCanonicalEntities,
        getCanonicalPredicates,
        getCommunityMetadata,
        getLabelsByGroup,
        getEntitiesByLabels,
        getAllCommunityIds,
        getTopConnectedNodesTool,
        getCommunitiesFromRelationshipsTool,
      ];

      for (const tool of this.tools) {
        if (!tool.name) {
          console.warn("[Orchestrator Init] Warning: Tool missing name:", tool);
        }
      }

      this.agent = createAgent({
        model: this.llm,
        tools: this.tools,
        systemPrompt: ORCHESTRATOR_SYSTEM_PROMPT,
      });
    } catch (error) {
      console.error("[Orchestrator Init] Failed to initialize OrchestratorAgent:", error);
      console.error("[Orchestrator Init] Error details:", JSON.stringify(error, null, 2));
      throw error;
    }
  }

  // ------------------------------------------------------------------
  // NEW primary path: deterministic branch selection (TypeScript) + a
  // single LLM call that only tunes parameters within the chosen branch(es).
  // ------------------------------------------------------------------

  /**
   * Decide which tool(s) fire for ONE set of entities/predicates — pure
   * TypeScript, no LLM judgment call.
   *
   * Rules:
   *   - 0 entities AND 0 predicates -> community_explore only
   *   - 0 entities AND predicates   -> predicate_scan only
   *   - 1 entity  (any predicates)  -> graph_hop + predicate_scan (if predicates)
   *   - 2+ entities (any predicates)-> graph_hop + find_paths + predicate_scan (if predicates)
   *
   * predicate_scan always fires alongside other tools when predicates exist,
   * giving a predicate-anchored view independent of entity traversal.
   */
  private static selectBranches(entityIds: string[], predicateIds: string[]): string[] {
    const hasPredicates = predicateIds.length > 0;
    if (!entityIds.length && !hasPredicates) return ["community_explore"];
    if (!entityIds.length) return ["predicate_scan"];
    const branches: string[] = [];
    branches.push("graph_hop");
    if (entityIds.length >= 2) branches.push("find_paths");
    if (hasPredicates) branches.push("predicate_scan");
    return branches;
  }

  /**
   * Decide branches for EACH community independently, so a comparison
   * query can't let one community's denser results crowd out another's
   * in a shared query/limit.
   *
   * For a single-community query (communityIds.length <= 1), this
   * collapses to the original behavior: one "community" entry using the
   * full flat entityIds/predicateIds, with community_id=null so
   * downstream spec-building doesn't add a redundant community filter.
   *
   * For 2+ communities, each community gets its OWN entity_ids slice
   * (from entitiesByCommunity) and its own selectBranches call, so e.g.
   * village 1 with 10 entities gets graph_hop+find_paths while village 2
   * with 0 entities falls back to community_explore — instead of both
   * villages being forced through one combined spec whose branch choice
   * and shared LIMIT are dictated by whichever village happens to have
   * more entities.
   */
  private static planPerCommunity(
    communityIds: string[],
    entitiesByCommunity: Record<string, string[]>,
    predicatesByCommunity: Record<string, string[]>,
    entityIds: string[],
    predicateIds: string[]
  ): CommunityPlan[] {
    if (communityIds.length <= 1) {
      return [{
        community_id: communityIds.length ? communityIds[0] : null,
        entity_ids: entityIds,
        predicate_ids: predicateIds,
        branches: OrchestratorAgent.selectBranches(entityIds, predicateIds),
      }];
    }

    return communityIds.map((cid) => {
      const cidEntities = entitiesByCommunity[cid] || [];
      const cidPredicates = predicatesByCommunity[cid] || [];
      return {
        community_id: cid,
        entity_ids: cidEntities,
        predicate_ids: cidPredicates,
        branches: OrchestratorAgent.selectBranches(cidEntities, cidPredicates),
      };
    });
  }

  /**
   * Plan worker_specs using pre-resolved canonical IDs.
   *
   * Branch selection (which of graph_hop / find_paths / community_explore
   * fire) is decided in TypeScript via planPerCommunity BEFORE the LLM is
   * ever called — it's a strict count-based rule, not a judgment call,
   * applied independently to EACH community so a comparison query gets
   * balanced coverage rather than one combined query per tool. The single
   * LLM call that follows only tunes parameters (depth, limit,
   * predicate_ids filter, predicate_properties) within those
   * already-chosen (community, branch) pairs; it cannot add, remove, or
   * reassign a branch to a different community.
   */
  async analyzeAndPlanWithContext(state: Record<string, any>): Promise<OrchestratorPlan> {
    const entityIds: string[] = state.preprocessor_entity_ids || [];
    const predicateIds: string[] = state.preprocessor_predicate_ids || [];
    const communityIds: string[] = state.preprocessor_community_ids || [];
    const entityDetails: Record<string, any> = state.preprocessor_entity_details || {};
    const predicateDetails: Record<string, any> = state.preprocessor_predicate_details || {};
    const entitiesByCommunity: Record<string, string[]> = state.preprocessor_entities_by_community || {};
    const predicatesByCommunity: Record<string, string[]> = state.preprocessor_predicates_by_community || {};
    const queryType: string = state.preprocessor_query_type || "general";
    const userQuery: string = state.userQuery || "";

    const communityPlans = OrchestratorAgent.planPerCommunity(
      communityIds, entitiesByCommunity, predicatesByCommunity, entityIds, predicateIds
    );
    for (const cp of communityPlans) {
      const label = cp.community_id || "(all/ungrouped)";
      console.log(
        `  🌳 Branch selection for ${label}: ${JSON.stringify(cp.branches)} ` +
        `(${cp.entity_ids.length} entities, ${cp.predicate_ids.length} predicates)`
      );
    }

    // Flat list of every (community_id, branch) pair the LLM must produce
    // exactly one spec for — used by validation/backfill below. Encoded as
    // a string key since TS objects can't use tuples as map keys the way
    // Python can.
    const requiredPairs: string[] = [];
    for (const cp of communityPlans) {
      for (const branch of cp.branches) {
        requiredPairs.push(OrchestratorAgent.pairKey(cp.community_id, branch));
      }
    }

    const contextBlock = OrchestratorAgent.buildContextBlock(
      entityDetails, predicateDetails, communityIds, queryType, communityPlans
    );

    const messages: BaseMessage[] = [
      new SystemMessage({ content: ORCHESTRATOR_SPEC_PROMPT }),
      new HumanMessage({
        content:
          `${contextBlock}\n\nUser Question: ${userQuery}\n\n` +
          `Emit exactly one worker_spec per (community, branch) pair listed ` +
          `above, tuning parameters per the rules in your instructions. ` +
          `Return ONLY valid JSON.`,
      }),
    ];

    const llm = await this.getLLM();
    const response = await llm.invoke(messages);
    const output = response.content as string;

    let plan: any = this.parseJsonFromOutput(output);

    if (!plan || !plan.worker_specs) {
      plan = {
        query_type: queryType,
        entities_found: entityIds,
        predicates_found: predicateIds,
        communities_identified: communityIds,
        worker_specs: OrchestratorAgent.buildSpecsFromCommunityPlans(communityPlans),
        resolution_method: "preprocessor_direct",
      };
    } else {
      plan = this.validateSpecs(plan, requiredPairs, communityPlans);
      plan.resolution_method = "preprocessor_llm";
    }

    // validateSpecs / buildSpecsFromCommunityPlans already enforce exactly
    // one spec per (community, branch) pair, so no further truncation is
    // needed.
    return {
      queryType: plan.query_type,
      entitiesFound: plan.entities_found || [],
      predicatesFound: plan.predicates_found || [],
      communitiesIdentified: plan.communities_identified || [],
      strategies: plan.worker_specs, // back-compat alias
      resolutionMethod: plan.resolution_method,
      rawOutput: output,
      userQuery,
    };
  }

  /** Encode a (communityId | null, branch) pair as a stable string key. */
  private static pairKey(communityId: string | null, branch: string): string {
    return `${communityId ?? "\u0000null"}::${branch}`;
  }

  private static buildContextBlock(
    entityDetails: Record<string, any>,
    predicateDetails: Record<string, any>,
    communityIds: string[],
    queryType: string,
    communityPlans: CommunityPlan[]
  ): string {
    const fmtIds = (ids: string[], details: Record<string, any>): string => {
      const lines = ids.map((cid) => {
        const d = details[cid] || {};
        const score = typeof d.score === "number" ? d.score.toFixed(2) : "0.00";
        return `  - ${cid} (name: "${d.name || "?"}", score: ${score})`;
      });
      return lines.length ? lines.join("\n") : "  (none)";
    };

    const sections = communityPlans.map((cp) => {
      const label = cp.community_id || "(ungrouped — single/no community)";
      return `### Community: ${label}
Entity Canonical IDs:
${fmtIds(cp.entity_ids, entityDetails)}
Predicate Canonical IDs:
${fmtIds(cp.predicate_ids, predicateDetails)}
Branches already selected for THIS community (emit exactly one worker_spec per branch, scoped to ONLY this community's IDs above):
${JSON.stringify(cp.branches)}`;
    });

    const communitySections = sections.join("\n\n");

    return `## Pre-Processed Context

### Query Type: ${queryType}
### All Community IDs: ${JSON.stringify(communityIds)}

${communitySections}

### IMPORTANT — Multi-Community Scoping
When more than one community section appears above, each is a SEPARATE worker_spec
target. A spec built for one community's branch must use ONLY that community's entity_ids/
predicate_ids and ONLY that community's community_id in its own "community_ids" field —
never mix entities from one community into a spec scoped to another, and never combine two
communities into a single spec even if they share the same branch name (e.g. both having
graph_hop). This is what keeps a comparison query from letting one community's results
crowd out another's.`;
  }

  /**
   * Keep only specs whose tool is in VALID_TOOLS AND whose (community_id,
   * tool) pair is in the already-decided requiredPairs list — never trust
   * free-form model output to dictate what code path executes, what
   * community a spec is scoped to, or to invent a (community, branch)
   * pair TypeScript didn't already select.
   *
   * A spec's community_id is read from its "community_ids" field (taking
   * the first/only entry — each required spec is scoped to exactly one
   * community, or null for the single/no-community case). If the model
   * dropped a required (community, branch) pair or duplicated one,
   * backfill/dedupe deterministically so the final spec list always has
   * exactly one entry per pair in requiredPairs.
   */
  private validateSpecs(
    plan: any,
    requiredPairs: string[],
    communityPlans: CommunityPlan[]
  ): any {
    const specs: any[] = plan.worker_specs || [];
    const byPair: Record<string, any> = {};

    for (const spec of specs) {
      const tool = spec.tool;
      if (!VALID_TOOLS.has(tool)) {
      
        continue;
      }

      const specCommunityIds: string[] = spec.community_ids || [];
      const specCid = specCommunityIds.length ? specCommunityIds[0] : null;
      const pair = OrchestratorAgent.pairKey(specCid, tool);

      if (!requiredPairs.includes(pair)) {
      
        continue;
      }
      if (pair in byPair) {
      
        continue;
      }

      spec.parameters = spec.parameters || {};
      if (!("predicate_properties" in spec.parameters)) spec.parameters.predicate_properties = [];
      byPair[pair] = spec;
    }

    const missing = requiredPairs.filter((p) => !(p in byPair));
    if (missing.length) {
      const missingSet = new Set(missing);
      const backfilled = OrchestratorAgent.buildSpecsFromCommunityPlans(communityPlans, missingSet);
      for (const spec of backfilled) {
        const specCid = (spec.community_ids && spec.community_ids.length) ? spec.community_ids[0] : null;
        byPair[OrchestratorAgent.pairKey(specCid, spec.tool)] = spec;
      }
    }

    // Preserve original requiredPairs order, not object insertion order.
    plan.worker_specs = requiredPairs.filter((p) => p in byPair).map((p) => byPair[p]);
    return plan;
  }

  /**
   * Deterministic fallback/backfill: build a default-parameter spec for
   * each (community, branch) pair across all communityPlans. Used both
   * when the LLM's JSON can't be parsed at all, and to backfill any
   * (community, branch) pair the LLM's output omitted.
   *
   * predicate_properties defaults to empty here since there's no LLM
   * judgment available to suggest property names in this path — the
   * worker still returns whatever properties exist on each edge
   * regardless, only the "which properties matter for this question" hint
   * is lost.
   */
  private static buildSpecsFromCommunityPlans(
    communityPlans: CommunityPlan[],
    onlyPairs?: Set<string>
  ): any[] {
    const specs: any[] = [];

    for (const cp of communityPlans) {
      const cid = cp.community_id;
      const entityIds = cp.entity_ids;
      const predicateIds = cp.predicate_ids;
      const branches = cp.branches;
      const communityIdsField = cid ? [cid] : [];
      const wants = (branch: string) => !onlyPairs || onlyPairs.has(OrchestratorAgent.pairKey(cid, branch));

      if (branches.includes("graph_hop") && wants("graph_hop")) {
        // depth 4 for a single entity (needs wider reach with no find_paths
        // partner), depth 2 for 2+ entities (find_paths covers longer-range
        // connectivity for those specs).
        const hopDepth = entityIds.length === 1 ? 4 : 2;
        specs.push({
          tool: "graph_hop",
          name: `entity_neighborhood_${cid || "all"}`,
          entity_ids: entityIds,
          predicate_ids: predicateIds,
          chunk_ids: [],
          community_ids: communityIdsField,
          parameters: { depth: hopDepth, limit: 50, predicate_properties: [] },
        });
      }

      if (branches.includes("find_paths") && wants("find_paths")) {
        specs.push({
          tool: "find_paths",
          name: `entity_path_search_${cid || "all"}`,
          entity_ids: entityIds,
          predicate_ids: [],
          chunk_ids: [],
          community_ids: communityIdsField,
          parameters: { depth: 3, limit: 20, predicate_properties: [] },
        });
      }

      if (branches.includes("community_explore") && wants("community_explore")) {
        specs.push({
          tool: "community_explore",
          name: `community_relationship_scan_${cid || "all"}`,
          entity_ids: [],
          predicate_ids: [],
          chunk_ids: [],
          community_ids: communityIdsField,
          parameters: { limit: 100, predicate_properties: [] },
        });
      }

      if (branches.includes("predicate_scan") && wants("predicate_scan")) {
        specs.push({
          tool: "predicate_scan",
          name: `predicate_relationship_scan_${cid || "all"}`,
          entity_ids: [],
          predicate_ids: predicateIds,
          chunk_ids: [],
          community_ids: communityIdsField,
          parameters: { limit: 50, predicate_properties: [] },
        });
      }
    }

    return specs;
  }

  private parseJsonFromOutput(output: string): any | null {
    let match = output.match(/```json\s*(\{[\s\S]*?\})\s*```/);
    if (match) {
      try { return JSON.parse(match[1]); } catch { /* fall through */ }
    }

    match = output.match(/```\s*(\{[\s\S]*?\})\s*```/);
    if (match) {
      try { return JSON.parse(match[1]); } catch { /* fall through */ }
    }

    const startIdx = output.indexOf("{");
    if (startIdx !== -1) {
      let braceCount = 0;
      let endIdx = startIdx;
      for (let i = startIdx; i < output.length; i++) {
        if (output[i] === "{") braceCount++;
        else if (output[i] === "}") {
          braceCount--;
          if (braceCount === 0) { endIdx = i + 1; break; }
        }
      }
      if (endIdx > startIdx) {
        try { return JSON.parse(output.substring(startIdx, endIdx)); } catch { /* fall through */ }
      }
    }

    return null;
  }

  private async getLLM() {
    if (!this.llm) {
      this.llm = await getReasoningLLM(this.llmProvider, this.llmModel, this.temperature);
    }
    return this.llm;
  }

  // ------------------------------------------------------------------
  // ORIGINAL ReAct-based fallback path — used only when the preprocessor
  // itself failed (state has no preprocessor_entity_ids/predicate_ids/
  // chunk_ids at all) and the orchestrator must resolve canonical IDs
  // itself via tool calls. Restricted to the SAME trichotomy as the
  // primary path (see buildComprehensiveStrategies/validateReactStrategies)
  // — worker.ts's TOOL_MAP maps "expansion"/"path"/"community_exploration"
  // approach strings onto the same dispatch table as the new tool names,
  // so this fallback path executes correctly without modification.
  // ------------------------------------------------------------------

  /**
   * Analyze user query and plan query strategies via ReAct tool calls.
   * Used only when the preprocessor pipeline failed entirely and no
   * canonical IDs/chunk IDs were resolved ahead of time.
   */
  async analyzeAndPlan(userQuery: string, chatHistory?: ChatTurn[]): Promise<OrchestratorPlan> {
    if (!this.llm || !this.agent) {
      await this.initialize();
    }

    try {

      const historyBlock = formatChatHistory(chatHistory);
      const enhancedQuery = `${historyBlock ? historyBlock + "\n\n" : ""}${ORCHESTRATOR_SYSTEM_PROMPT}

User Question: ${userQuery}

Please:
1. **Detect if this is a community query**: Check if the question mentions a specific
   village or moo/หมู่. If so, call \`get_community_ids_from_relationships()\` to see
   available communities, then match the query to the correct community_id and include
   it in every strategy's \`community_ids\` list.

2. **Find canonical entities/predicates**: Use get_canonical_entities and
   get_canonical_predicates to resolve the question's key terms to canonical IDs.

3. **Apply the strict strategy rule** from your instructions above based on how many
   canonical entity IDs you found — 0 entities+predicates -> community_exploration only,
   1 entity -> expansion only, 2+ entities -> expansion AND path. Do not add any other
   strategy shape.

**IMPORTANT**: Return ONLY valid JSON with actual data from tool results, not template
placeholders.

Output your final plan in this JSON format:
{
  "query_type": "community" | "general",
  "entities_found": ["uuid-1", "uuid-2"],
  "predicates_found": ["uuid-3"],
  "communities_identified": ["community_id_1"],
  "strategies": [
    {
      "name": "entity_expansion",
      "description": "Expand 1-hop neighborhood relationships from the entities",
      "approach": "expansion",
      "canonical_ids": {
        "entities": ["uuid-1", "uuid-2"],
        "predicates": []
      },
      "community_ids": ["community_id_1"],
      "parameters": {"depth": 1, "limit": 50, "predicate_properties": []}
    }
  ]
}

Replace the example UUIDs above with actual canonical_ids from your tool calls. Do NOT use placeholder text like "[...list...]" - use real values. The "approach" field must be exactly one of "expansion", "path", "community_exploration" — never "direct" or anything else.`;

      const messages: BaseMessage[] = [new HumanMessage({ content: enhancedQuery })];

      const result = await this.agent.invoke({ messages });

      let output = "";
      const intermediateSteps: IntermediateStep[] = [];
      const pendingToolCalls: Record<string, any> = {};


      if (result.messages) {
        for (const msg of result.messages) {
          if (msg.content) {
            output += msg.content + "\n";
          }

          if (msg instanceof AIMessage) {
            if (msg.tool_calls && msg.tool_calls.length > 0) {
              for (const tc of msg.tool_calls) {
                if (tc.id) pendingToolCalls[tc.id] = tc;
              }
            } 
          } else if (msg instanceof ToolMessage) {
            const tc = pendingToolCalls[msg.tool_call_id];
            if (tc) intermediateSteps.push({ action: tc, observation: msg.content as string });
          }
        }
      }


      let plan: OrchestratorPlan | null = this.parseJsonFromOutput(output) as any;
      if (plan) (plan as any).resolutionMethod = "matched";

      if (!plan) {
        plan = this.createBasicPlanFromSteps(intermediateSteps);
        if (!plan) {
          plan = await this.tryLabelGroupExpansion(userQuery);
        }
      }

      if (!plan || !plan.strategies || plan.strategies.length === 0) {
        const labelExpansionPlan = await this.tryLabelGroupExpansion(userQuery);
        if (labelExpansionPlan && labelExpansionPlan.strategies?.length) {
          plan = labelExpansionPlan;
          plan.resolutionMethod = "label_group_expansion";
        } else {
          const fallback = await this.createConnectivityFallbackPlan();
          if (plan) {
            plan.strategies = fallback.strategies;
            plan.resolutionMethod = plan.resolutionMethod || "fallback_top_connected";
          } else {
            plan = fallback;
          }
        }
      }

      plan.strategies = OrchestratorAgent.validateReactStrategies(plan.strategies || []);
      (plan as any).workerSpecs = plan.strategies; // forward-compat alias
      plan.rawOutput = output;
      plan.userQuery = userQuery;

      return plan;
    } catch (error) {
      console.error(`\n❌ Orchestrator analyzeAndPlan error: ${error}`);
      throw error;
    }
  }

  /**
   * Drop any ReAct-path strategy whose approach isn't one of the three
   * allowed values — same never-trust-free-form-output principle as
   * validateSpecs on the primary path. The ReAct agent's own JSON output
   * has no structural enforcement otherwise, since it comes from a
   * tool-calling loop rather than a single constrained call.
   */
  private static validateReactStrategies(strategies: Strategy[]): Strategy[] {
    const allowedApproaches = new Set(["expansion", "path", "community_exploration"]);
    const valid: Strategy[] = [];
    for (const strat of strategies) {
      const approach = strat.approach;
      if (approach && allowedApproaches.has(approach)) {
        strat.parameters = strat.parameters || {};
        if (!("predicate_properties" in strat.parameters)) strat.parameters.predicate_properties = [];
        valid.push(strat);
      } else {
      
      }
    }
    return valid;
  }

  /**
   * Build query strategies for the ReAct fallback path — restricted to
   * the same strict trichotomy as the primary preprocessor-fed path (see
   * selectBranches):
   *   - 0 entities AND 0 predicates -> community_exploration only
   *   - 1 entity                    -> expansion only
   *   - 2+ entities                 -> expansion AND path
   *
   * Emits legacy "approach" keys ("expansion"/"path"/"community_exploration"),
   * which worker.ts's TOOL_MAP still understands for this fallback path.
   * No "direct" strategy, no predicate-only strategy, no deep_expansion —
   * those approaches are no longer part of the orchestrator's vocabulary
   * in either path.
   */
  private buildComprehensiveStrategies(
    entityIds: string[],
    predicateIds: string[],
    communityIds: string[],
    strategyPrefix: string = ""
  ): Strategy[] {
    const strategies: Strategy[] = [];

    if (!entityIds.length && !predicateIds.length) {
      strategies.push({
        name: `${strategyPrefix}community_exploration`,
        description: "Explore all relationships filtered by community_id — no entity/predicate anchor was found",
        approach: "community_exploration",
        canonical_ids: { entities: [], predicates: [] },
        community_ids: communityIds,
        parameters: { limit: 100, predicate_properties: [] },
      });
      return strategies;
    }

    if (entityIds.length) {
      strategies.push({
        name: `${strategyPrefix}entity_expansion`,
        description: "Expand 1-hop neighborhood relationships from the entities",
        approach: "expansion",
        canonical_ids: { entities: entityIds, predicates: predicateIds },
        community_ids: communityIds,
        parameters: { depth: 1, limit: 50, predicate_properties: [] },
      });
    }

    if (entityIds.length >= 2) {
      strategies.push({
        name: `${strategyPrefix}entity_paths`,
        description: "Find paths connecting the identified entities",
        approach: "path",
        canonical_ids: { entities: entityIds, predicates: [] },
        community_ids: communityIds,
        parameters: { depth: 3, limit: 20, predicate_properties: [] },
      });
    }

    return strategies;
  }

  /**
   * Try to find entities via label group expansion. Unchanged from the
   * original TS implementation (filesystem YAML read + manual parsing,
   * since js-yaml is not available as a dependency) — used only inside
   * the ReAct fallback path. Only the final buildComprehensiveStrategies
   * call has been updated to the new trichotomy.
   */
  private async tryLabelGroupExpansion(userQuery: string): Promise<OrchestratorPlan | null> {
    try {
      const projectRoot = path.join(__dirname, "../..");
      const configPath = path.join(projectRoot, "configs", "label_group_config.yaml");

      if (!fs.existsSync(configPath)) {
        
        return null;
      }

      const configContent = fs.readFileSync(configPath, "utf-8");
      let labelGroups: Record<string, string> = {};
      try {
        const lines = configContent.split("\n");
        for (const line of lines) {
          const match = line.match(/^\s*([^:]+):\s*(.+)$/);
          if (match) {
            labelGroups[match[1].trim()] = match[2].trim();
          }
        }
      } catch (e) {
        
        return null;
      }

      const labelGroupList = Object.entries(labelGroups)
        .map(([key, value]) => `- ${key}: ${value}`)
        .join("\n");

      const identificationPrompt = `Based on the user's question and the available label groups, identify the most relevant label group(s).

User Question: ${userQuery}

Available Label Groups:
${labelGroupList}

Respond with ONLY a JSON object in this format:
{
  "relevant_groups": ["GroupName1", "GroupName2"],
  "reasoning": "Brief explanation of why these groups are relevant"
}

If multiple groups are relevant, list up to 3 in order of relevance. Use exact group names from the list above.`;

      const messages = [new HumanMessage({ content: identificationPrompt })];
      const response = await this.llm!.invoke(messages);

      let jsonMatch = (response.content as string).match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
      if (!jsonMatch) jsonMatch = (response.content as string).match(/(\{[\s\S]*\})/);
      if (!jsonMatch) {
        
        return null;
      }

      const groupData = JSON.parse(jsonMatch[1]);
      const relevantGroups = groupData.relevant_groups || [];

      if (!relevantGroups || relevantGroups.length === 0) {
        
        return null;
      }

      
      

      const allLabels: any[] = [];
      for (const group of relevantGroups.slice(0, 3)) {
        try {
          const labelsResult = await getLabelsByGroup.invoke({ label_group: group, limit: 50 });
          const labelsJson = typeof labelsResult === "string" ? labelsResult : (labelsResult as any).content;
          const labels = JSON.parse(labelsJson);
          allLabels.push(...labels);
          
        } catch (e) {
          
        }
      }

      if (!allLabels || allLabels.length === 0) {
        
        return null;
      }

      const labelsSummary = allLabels
        .slice(0, 100)
        .map((label: any) => `- ${label.name} (group: ${label.group || "N/A"}, type: ${label.type || "N/A"})`)
        .join("\n");

      const selectionPrompt = `Based on the user's question, select the most relevant labels from the list below.

User Question: ${userQuery}

Available Labels:
${labelsSummary}

Respond with ONLY a JSON object in this format:
{
  "selected_labels": ["LabelName1", "LabelName2", "LabelName3"],
  "reasoning": "Brief explanation of why these labels are most relevant"
}

Select up to 5 most relevant labels. Use exact label names from the list above.`;

      const selectionMessages = [new HumanMessage({ content: selectionPrompt })];
      const selectionResponse = await this.llm!.invoke(selectionMessages);

      let selectionMatch = (selectionResponse.content as string).match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
      if (!selectionMatch) selectionMatch = (selectionResponse.content as string).match(/(\{[\s\S]*\})/);
      if (!selectionMatch) {
        
        return null;
      }

      const selectionData = JSON.parse(selectionMatch[1]);
      const selectedLabels = selectionData.selected_labels || [];

      if (!selectedLabels || selectedLabels.length === 0) {
        
        return null;
      }

      
      

      const entitiesResult = await getEntitiesByLabels.invoke({ label_names: selectedLabels.join(", "), limit: 50 });
      const entitiesJson = typeof entitiesResult === "string" ? entitiesResult : (entitiesResult as any).content;
      const entities = JSON.parse(entitiesJson);

      if (!entities || entities.length === 0) {
        
        return null;
      }

      

      const entityIds = (entities as any[]).filter((e: any) => e.canonical_id).map((e: any) => e.canonical_id);

      if (!entityIds || entityIds.length === 0) {
        
        return null;
      }

      const strategies = this.buildComprehensiveStrategies(entityIds, [], [], "label_based_");

      return {
        entitiesFound: entityIds,
        predicatesFound: [],
        communitiesIdentified: [],
        labelGroupsUsed: relevantGroups,
        labelsSelected: selectedLabels,
        resolutionMethod: "label_group_expansion",
        strategies,
      };
    } catch (error) {
      console.error(`[Label Expansion] Error during label group expansion: ${error}`);
      return null;
    }
  }

  /**
   * Build a fallback plan seeded by the top 20 most connected nodes.
   */
  private async createConnectivityFallbackPlan(): Promise<OrchestratorPlan> {
    try {
      const topNodesJson = await getTopConnectedNodesTool.invoke({});
      const topNodes = JSON.parse(topNodesJson);
      const topIds = (topNodes as any[]).filter((node: any) => node.canonical_id).map((node: any) => node.canonical_id);

      console.log(`[Connectivity Fallback] Found ${topIds.length} top-connected nodes`);

      const strategies = this.buildComprehensiveStrategies(topIds, [], [], "top_connected_");

      return {
        entitiesFound: topIds,
        predicatesFound: [],
        communitiesIdentified: [],
        resolutionMethod: "fallback_top_connected",
        strategies,
      };
    } catch (error) {
      console.error(`Error creating connectivity fallback plan: ${error}`);
      return {
        entitiesFound: [],
        predicatesFound: [],
        communitiesIdentified: [],
        resolutionMethod: "fallback_error",
        strategies: [],
      };
    }
  }

  /**
   * Create a basic plan from intermediate tool outputs.
   */
  private createBasicPlanFromSteps(intermediateSteps: IntermediateStep[]): OrchestratorPlan | null {
    const entities: string[] = [];
    const predicates: string[] = [];
    const communities: string[] = [];

  

    for (const { action, observation } of intermediateSteps) {
      const toolName = action?.name || "";

      try {
        const obsData = JSON.parse(observation);

        if (toolName.includes("canonical_entities") || toolName.includes("get_canonical_entities")) {
          if (Array.isArray(obsData)) {
            for (const item of obsData) {
              if (typeof item === "object" && item.canonical_id) {
                entities.push(item.canonical_id);
              }
            }
          }
        }

        if (toolName.includes("canonical_predicates") || toolName.includes("get_canonical_predicates")) {
          if (Array.isArray(obsData)) {
            for (const item of obsData) {
              if (typeof item === "object" && item.canonical_id) {
                predicates.push(item.canonical_id);
              }
            }
          }
        }

        if (toolName.includes("community_metadata")) {
          if (Array.isArray(obsData)) {
            for (const item of obsData) {
              if (typeof item === "object" && item.community_id) {
                communities.push(item.community_id);
              }
            }
          }
        }

        if (toolName.includes("get_community_ids_from_relationships")) {
          if (Array.isArray(obsData)) {
            for (const item of obsData) {
              if (typeof item === "string") {
                communities.push(item);
              }
            }
          }
        }
      } catch (e) {
        console.log(`  [extraction error] ${toolName}: ${e}`);
      }
    }

    const entityList = [...new Set(entities)];
    const predicateList = [...new Set(predicates)];
    const communityList = [...new Set(communities)];

    if (entityList.length === 0 && predicateList.length === 0) {
      return null; // Signal to try label expansion
    }

    const strategies = this.buildComprehensiveStrategies(entityList, predicateList, communityList, "partial_match_");

    return {
      entitiesFound: entityList,
      predicatesFound: predicateList,
      communitiesIdentified: communityList,
      resolutionMethod: "partial_match",
      strategies,
    };
  }
}

export default OrchestratorAgent;