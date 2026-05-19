/**
 * Orchestrator agent for multi-agent reasoning system.
 *
 * Analyzes user queries, retrieves canonical IDs from Qdrant, and plans
 * up to 5 different query strategies for worker agents to execute.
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


const ORCHESTRATOR_SYSTEM_PROMPT = `You are an Orchestrator Agent for a knowledge graph reasoning system.

Your role is to:
1. Analyze the user's question to identify key entities, relationships, and concepts
2. Use Qdrant tools to find canonical IDs for entities and predicates
3. Check community metadata to understand how the graph is organized
4. Plan up to 5 different query strategies that could answer the question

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

When interpreting tool results, always extract \`canonical_id\` (not any other ID field) for use
in strategy \`canonical_ids\`, and use \`name\` when you need a human-readable label.

## Query Strategy Planning

For each strategy, specify:
- **name**: Short descriptive name (e.g., "direct_entity_query", "expanded_relationships")
- **description**: What this strategy aims to find
- **approach**: High-level approach (e.g., "direct", "expansion", "path")
- **canonical_ids**: Relevant entity/predicate canonical IDs to use
- **community_ids**: Relevant community IDs to filter by (if applicable)
- **parameters**: Additional parameters like depth, relationship types, etc.

## Strategy Types to Include

When creating strategies, ensure you cover multiple query approaches:
1. **Direct Connections**: Direct triples/relationships involving the entities (approach: "direct")
2. **Graph Expansion**: 1-hop or 2-hop neighborhood exploration (approach: "expansion")
3. **Predicate-based**: Connections using specific relationship types (approach: "direct" with predicates)
4. **Path Finding**: Paths between entities if 2+ entities found (approach: "path")
5. **Community Exploration**: For broad community queries, query all relationships filtered by community_id (approach: "community_exploration")

This multi-faceted approach ensures comprehensive coverage of the knowledge graph.

## Community-Based Query Filtering

**IMPORTANT**: If the user's query is community-based (mentions specific village, "moo"/"หมู่", sub-district, or location):

1. **Get available community IDs**: FIRST call \`get_community_ids_from_relationships()\` to see what community IDs exist in Neo4j relationships
2. **Match the query to a community_id**: Match the user's query to available community IDs (e.g., "หมู่ 1" might match "หมู่ 1_village" or similar)

### Broad vs Specific Community Queries

**Broad Community Query** (e.g., "What can we know about หมู่ 1?", "Tell me about Moo 1"):
- The user wants comprehensive information about a community
- Create 3 PARALLEL strategy approaches:
  1. **Entity-based**: Query entities that match the community name
  2. **Label-based**: Query entities by relevant label groups (Community, Person, Activity, Organization)
  3. **Community-filtered**: Query ALL relationships where \`r.community_id\` matches the community
- All 3 strategies should include the matched \`community_id\` in the \`community_ids\` list

**Specific Community Query** (e.g., "Who are the leaders in หมู่ 1?", "What activities happen in Moo 1?"):
- The user has a specific question about the community
- Use regular entity/predicate-based strategies with community_id filter

**Neo4j Relationship Structure**:
- Relationships (predicates) have a \`community_id\` property
- Example: \`(subject)-[r]->(object)\` where \`r.community_id = "หมู่ 1_village"\`
- Worker agents will filter relationships using: \`WHERE r.community_id IN $community_ids\`

## Fallback When No Entities or Predicates Are Found

If get_canonical_entities and get_canonical_predicates return no matches:
1. Call get_top_connected_nodes to retrieve the 20 most connected nodes
2. Use those nodes as entry points — treat their canonical_ids as the seed entities
3. Build strategies that explore the graph from these high-connectivity nodes
   (e.g., expand their relationships, find communities they belong to, trace paths between them)
4. Do NOT emit a bare "fallback_query" with empty canonical_ids

## Important Notes

- Edges in the graph can be differentiated by community_id in their metadata
- Use community_metadata_registry to understand which communities might be relevant
- Plan diverse strategies: some direct, some exploratory, some focused on relationships
- Maximum 5 strategies - prioritize the most promising approaches
- Each strategy should be distinct and offer a different perspective

## Output Format

For each user query, follow these steps:

1. **Detect if this is a broad community query**: Check if the query is asking for general/comprehensive information about a community (e.g., "What can we know about หมู่ 1?", "Tell me about Moo 1") vs a specific question.

2. **Get community IDs if community-based**: If the question mentions a specific village or moo/หมู่, call \`get_community_ids_from_relationships()\` to see available communities, then match the query to the correct community_id.

3. **For BROAD community queries, create 3 parallel strategies**:
   a. Entity-based: Find entities matching the community name and query their connections
   b. Label-based: Get entities from relevant label groups (Community, Person, Activity, etc.)
   c. Community-exploration: Query ALL relationships filtered by the community_id (approach: "community_exploration")

4. **For specific community queries**: Use regular entity/predicate-based strategies with community_id filter

5. **For non-community queries**: Use the tools to find canonical entities and predicates, then plan diverse strategies

**IMPORTANT**: Return ONLY valid JSON with actual data from tool results, not template placeholders.

Output your final plan as a structured JSON object with a "strategies" list.`;

interface StrategyParameters {
  limit?: number;
  depth?: number;
  [key: string]: any;
}

interface CanonicalIds {
  entities: string[];
  predicates: string[];
}

interface Strategy {
  name: string;
  description: string;
  approach: string;
  canonicalIds: CanonicalIds;
  communityIds: string[];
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
   */
  async initialize(): Promise<void> {
    try {
      console.log("[Orchestrator Init] Starting initialization...");
      console.log("[Orchestrator Init] Provider:", this.llmProvider);
      console.log("[Orchestrator Init] Model:", this.llmModel);
      console.log("[Orchestrator Init] Temperature:", this.temperature);
      
      this.llm = await getReasoningLLM(this.llmProvider, this.llmModel, this.temperature);
      
      // Log LLM configuration details
      console.log("[Orchestrator Init] LLM initialized successfully");
      console.log("[Orchestrator Init] LLM baseURL:", (this.llm as any).client?.baseURL || (this.llm as any).clientConfig?.baseURL || "unknown");
      console.log("[Orchestrator Init] LLM model name:", (this.llm as any).modelName || this.llmModel);
      console.log("[Orchestrator Init] API key source: AWS Secrets Manager");

      // Setup tools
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
      
      console.log("[Orchestrator Init] Tools configured:", this.tools.length, "tools");
      
      // Log tool names and schemas for debugging
      console.log("[Orchestrator Init] Tool names:", this.tools.map(t => t.name || t.func?.name || "unknown").join(", "));
      
      // Check if tools have proper structure
      for (const tool of this.tools) {
        if (!tool.name) {
          console.warn("[Orchestrator Init] Warning: Tool missing name:", tool);
        }
        if (tool.schema) {
          const schemaSize = JSON.stringify(tool.schema).length;
          console.log(`[Orchestrator Init] Tool "${tool.name}" schema size: ${schemaSize} bytes`);
        }
      }

      // Create agent using LangChain's createAgent (runs on LangGraph)
      console.log("[Orchestrator Init] Creating agent...");
      console.log("[Orchestrator Init] System prompt will be added to messages");
      console.log("[Orchestrator Init] System prompt length:", ORCHESTRATOR_SYSTEM_PROMPT.length, "characters");
      
      this.agent = createAgent({
        model: this.llm,
        tools: this.tools,
        systemPrompt: ORCHESTRATOR_SYSTEM_PROMPT,
      });
      
      console.log("[Orchestrator Init] Agent created successfully");
    } catch (error) {
      console.error("[Orchestrator Init] Failed to initialize OrchestratorAgent:", error);
      console.error("[Orchestrator Init] Error details:", JSON.stringify(error, null, 2));
      throw error;
    }
  }

  /**
   * Analyze user query and plan query strategies.
   *
   * @param userQuery - The user's natural language question
   * @returns Plan containing strategies and metadata
   */
  async analyzeAndPlan(userQuery: string): Promise<OrchestratorPlan> {
    if (!this.llm || !this.agent) {
      await this.initialize();
    }

    try {
      console.log("[Orchestrator] Starting analyzeAndPlan for query:", userQuery.substring(0, 100));
      console.log("[Orchestrator] Using provider:", this.llmProvider);
      console.log("[Orchestrator] Using model:", this.llmModel);
      console.log("[Orchestrator] Agent ready:", !!this.agent);
      console.log("[Orchestrator] LLM ready:", !!this.llm);
      console.log("[Orchestrator] Tools count:", this.tools.length);
      
      // Execute agent with system prompt + user query
      const messages: BaseMessage[] = [
        // new SystemMessage({ content: ORCHESTRATOR_SYSTEM_PROMPT }),
        new HumanMessage({ content: userQuery })
      ];
      console.log("[Orchestrator] Message prepared, length:", JSON.stringify(messages).length, "bytes");
      console.log("[Orchestrator] Invoking agent...");
      
      const startTime = Date.now();
      const result = await this.agent.invoke({ messages });
      const duration = Date.now() - startTime;
      
      console.log("[Orchestrator] Agent invocation completed in", duration, "ms");

      // Extract output from messages
      let output = "";
      const intermediateSteps: IntermediateStep[] = [];
      const pendingToolCalls: Record<string, any> = {};

      console.log("\n[Orchestrator Debug] ── Message trace ──────────────────────────");

      if (result.messages) {
        for (const msg of result.messages) {
          // Accumulate final text output
          if (msg.content) {
            output += msg.content + "\n";
          }

          // AIMessage: may contain tool calls
          if (msg instanceof AIMessage) {
            if (msg.tool_calls && msg.tool_calls.length > 0) {
              for (const tc of msg.tool_calls) {
                if (tc.id) {
                  pendingToolCalls[tc.id] = tc;
                }
                console.log(
                  `  [tool_call] ${tc.name}  args=${JSON.stringify(tc.args)}`
                );
              }
            } else if (msg.content) {
              const preview = (msg.content as string).substring(0, 300).replace(/\n/g, " ");
              console.log(
                `  [ai_response] ${preview}${
                  (msg.content as string).length > 300 ? "..." : ""
                }`
              );
            }
          }

          // ToolMessage: result returned by a tool
          else if (msg instanceof ToolMessage) {
            const tc = pendingToolCalls[msg.tool_call_id];
            const toolName = tc?.name || msg.name || "unknown_tool";

            try {
              const toolResult = JSON.parse(msg.content as string);
              const resultCount = Array.isArray(toolResult)
                ? toolResult.length
                : "non-list";
              console.log(`  [tool_result] ${toolName} → ${resultCount} results`);

              if (Array.isArray(toolResult) && toolResult.length > 0) {
                for (const item of toolResult.slice(0, 3)) {
                  if (typeof item === "object" && item !== null) {
                    console.log(
                      `    • canonical_id=${item.canonical_id} name=${item.name} score=${item.score}`
                    );
                  } else {
                    console.log(`    • ${item}`);
                  }
                }
                if (toolResult.length > 3) {
                  console.log(`    … and ${toolResult.length - 3} more`);
                }
              } else if (Array.isArray(toolResult)) {
                console.log(`    (empty list — no matches above threshold)`);
              }

              if (tc) {
                intermediateSteps.push({ action: tc, observation: msg.content as string });
              }
            } catch (e) {
              const preview = (msg.content as string).substring(0, 200);
              console.log(`  [tool_result] ${toolName} → (raw) ${preview}`);
            }
          }
        }
      }

      console.log("[Orchestrator Debug] ────────────────────────────────────────────\n");

      // Try to parse JSON from output
      let plan: OrchestratorPlan | null = null;

      // Method 1: Try markdown code fence with json tag
      let jsonMatch = output.match(/```json\s*(\{[\s\S]*?\})\s*```/);
      if (jsonMatch) {
        try {
          plan = JSON.parse(jsonMatch[1]);
          if (plan) plan.resolutionMethod = "matched";
          console.log(
            `[Orchestrator Debug] JSON parsed from \`\`\`json fence — resolutionMethod=matched`
          );
        } catch (e) {
          console.log(
            `[Orchestrator Debug] JSON parse failed (method 1): ${e}`
          );
        }
      }

      // Method 2: Try markdown code fence without json tag
      if (!plan) {
        jsonMatch = output.match(/```\s*(\{[\s\S]*?\})\s*```/);
        if (jsonMatch) {
          try {
            plan = JSON.parse(jsonMatch[1]);
            if (plan) plan.resolutionMethod = "matched";
            console.log(
              `[Orchestrator Debug] JSON parsed from \`\`\` fence — resolutionMethod=matched`
            );
          } catch (e) {
            console.log(
              `[Orchestrator Debug] JSON parse failed (method 2): ${e}`
            );
          }
        }
      }

      // Method 3: Try to find bare JSON object
      if (!plan) {
        const startIdx = output.indexOf("{");
        if (startIdx !== -1) {
          let braceCount = 0;
          let endIdx = startIdx;
          for (let i = startIdx; i < output.length; i++) {
            if (output[i] === "{") {
              braceCount++;
            } else if (output[i] === "}") {
              braceCount--;
              if (braceCount === 0) {
                endIdx = i + 1;
                break;
              }
            }
          }

          if (endIdx > startIdx) {
            const jsonStr = output.substring(startIdx, endIdx);
            try {
              plan = JSON.parse(jsonStr);
              if (plan) plan.resolutionMethod = "matched";
              console.log(
                `[Orchestrator Debug] JSON parsed from bare object — resolutionMethod=matched`
              );
            } catch (e) {
              console.log(
                `[Orchestrator Debug] JSON parse failed (method 3): ${e}`
              );
              console.log(
                `[Orchestrator Debug] Attempted JSON (first 500 chars): ${jsonStr.substring(
                  0,
                  500
                )}`
              );
            }
          }
        }
      }

      // Normalize snake_case to camelCase if plan was parsed
      if (plan) {
        plan = this.normalizePlanKeys(plan);
      }

      // Fallback to alternative strategies if JSON parsing failed
      if (!plan) {
        console.log(
          `[Orchestrator Debug] All JSON parsing methods failed — extracting from tool steps`
        );
        plan = this.createBasicPlanFromSteps(intermediateSteps);

        if (!plan) {
          console.log(
            `[Orchestrator Debug] Tool extraction failed — trying label group expansion`
          );
          plan = await this.tryLabelGroupExpansion(userQuery);
        }
      }

      // Ensure we have strategies
      if (
        !plan ||
        !plan.strategies ||
        plan.strategies.length === 0
      ) {
        if (plan) {
          console.log(
            `[Orchestrator Debug] Plan has no strategies — trying label group expansion`
          );
        } else {
          console.log(
            `[Orchestrator Debug] No plan created — trying label group expansion`
          );
        }

        const labelExpansionPlan = await this.tryLabelGroupExpansion(userQuery);
        if (
          labelExpansionPlan &&
          labelExpansionPlan.strategies &&
          labelExpansionPlan.strategies.length > 0
        ) {
          plan = labelExpansionPlan;
          plan.resolutionMethod = "label_group_expansion";
          console.log(
            `[Orchestrator Debug] Label group expansion successful — found ${plan.strategies.length} strategies`
          );
        } else {
          console.log(
            `[Orchestrator Debug] Label group expansion failed — falling back to top-connected`
          );
          const fallback = await this.createConnectivityFallbackPlan();
          if (plan) {
            plan.strategies = fallback.strategies;
            plan.resolutionMethod = plan.resolutionMethod || "fallback_top_connected";
          } else {
            plan = fallback;
          }
        }
      }

      // Limit to 5 strategies
      plan.strategies = plan.strategies.slice(0, 5);

      // Add metadata
      plan.rawOutput = output;
      plan.userQuery = userQuery;

      return plan;
    } catch (error) {
      console.error("[Orchestrator] Error in analyzeAndPlan:", error);
      console.error("[Orchestrator] Error type:", error?.constructor?.name);
      console.error("[Orchestrator] Error message:", (error as any)?.message);
      console.error("[Orchestrator] Error status:", (error as any)?.status);
      console.error("[Orchestrator] Error code:", (error as any)?.code);
      console.error("[Orchestrator] Provider:", this.llmProvider);
      console.error("[Orchestrator] Model:", this.llmModel);
      
      // Check if this is a 500 error from OpenRouter
      if ((error as any)?.status === 500 && this.llmProvider === "openrouter") {
        console.error("[Orchestrator] OpenRouter 500 Error Diagnostics:");
        console.error("  - This may indicate OpenRouter backend timeout or overload");
        console.error("  - Model:", this.llmModel);
        console.error("  - System prompt length:", ORCHESTRATOR_SYSTEM_PROMPT.length, "chars");
        console.error("  - Number of tools:", this.tools.length);
        console.error("  - Suggestions:");
        console.error("    1. Try a different model (e.g., 'anthropic/claude-3-haiku')");
        console.error("    2. Reduce number of tools or simplify system prompt");
        console.error("    3. Check OpenRouter status page for service issues");
        console.error("    4. Verify model supports function calling");
      }
      
      console.error("[Orchestrator] Full error:", JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
      throw error;
    }
  }

  /**
   * Normalize JSON keys from snake_case to camelCase.
   * The LLM returns snake_case but our TypeScript interfaces expect camelCase.
   */
  private normalizePlanKeys(plan: any): OrchestratorPlan {
    return {
      queryType: plan.query_type || plan.queryType,
      entitiesFound: plan.entities_found || plan.entitiesFound || [],
      predicatesFound: plan.predicates_found || plan.predicatesFound || [],
      communitiesIdentified: plan.communities_identified || plan.communitiesIdentified || [],
      strategies: plan.strategies || [],
      resolutionMethod: plan.resolution_method || plan.resolutionMethod,
      rawOutput: plan.raw_output || plan.rawOutput,
      userQuery: plan.user_query || plan.userQuery,
      labelGroupsUsed: plan.label_groups_used || plan.labelGroupsUsed,
      labelsSelected: plan.labels_selected || plan.labelsSelected,
    };
  }

  /**
   * Build comprehensive query strategies covering multiple approaches.
   */
  private buildComprehensiveStrategies(
    entityIds: string[] = [],
    predicateIds: string[] = [],
    communityIds: string[] = [],
    strategyPrefix: string = ""
  ): Strategy[] {
    const strategies: Strategy[] = [];

    // Strategy 1: Direct triples involving entities
    if (entityIds.length > 0) {
      strategies.push({
        name: `${strategyPrefix}entity_direct`,
        description:
          "Direct triples and connections from the identified entities",
        approach: "direct",
        canonicalIds: {
          entities: entityIds,
          predicates: [],
        },
        communityIds: communityIds,
        parameters: { limit: 50 },
      });
    }

    // Strategy 2: Graph expansion from entities
    if (entityIds.length > 0) {
      strategies.push({
        name: `${strategyPrefix}entity_expansion`,
        description: "Expand 1-hop neighborhood relationships from the entities",
        approach: "expansion",
        canonicalIds: {
          entities: entityIds,
          predicates: [],
        },
        communityIds: communityIds,
        parameters: { depth: 1, limit: 50 },
      });
    }

    // Strategy 3: Predicate-based connections
    if (predicateIds.length > 0) {
      strategies.push({
        name: `${strategyPrefix}predicate_connections`,
        description:
          "Find all connections using the identified relationship types",
        approach: "direct",
        canonicalIds: {
          entities: entityIds,
          predicates: predicateIds,
        },
        communityIds: communityIds,
        parameters: { limit: 50 },
      });
    }

    // Strategy 4: Paths between entities (if we have 2+ entities)
    if (entityIds.length >= 2) {
      strategies.push({
        name: `${strategyPrefix}entity_paths`,
        description: "Find paths connecting the identified entities",
        approach: "path",
        canonicalIds: {
          entities: entityIds,
          predicates: [],
        },
        communityIds: communityIds,
        parameters: { depth: 3, limit: 20 },
      });
    }

    // Strategy 5: Deeper expansion (2-hop) if we have few entities
    if (entityIds.length > 0 && entityIds.length <= 5) {
      strategies.push({
        name: `${strategyPrefix}deep_expansion`,
        description: "Explore 2-hop relationships to find broader context",
        approach: "expansion",
        canonicalIds: {
          entities: entityIds,
          predicates: [],
        },
        communityIds: communityIds,
        parameters: { depth: 2, limit: 30 },
      });
    }

    return strategies.slice(0, 5); // Limit to max 5 strategies
  }

  /**
   * Build a community exploration strategy that queries ALL relationships in a community.
   * 
   * This strategy is used for broad community queries where the user wants to know
   * everything about a community, not just specific entities.
   * 
   * NOTE: This method is available for future use when implementing broad community query handling.
   * It matches the Python implementation structure.
   */
  // private buildCommunityExplorationStrategy(
  //   communityIds: string[],
  //   strategyPrefix: string = ""
  // ): Strategy {
  //   return {
  //     name: `${strategyPrefix}community_exploration`,
  //     description: `Explore all relationships and entities within the community`,
  //     approach: "community_exploration",
  //     canonicalIds: {
  //       entities: [],
  //       predicates: [],
  //     },
  //     communityIds: communityIds,
  //     parameters: { limit: 100 },
  //   };
  // }

  /**
   * Try to find entities via label group expansion.
   */
  private async tryLabelGroupExpansion(
    userQuery: string
  ): Promise<OrchestratorPlan | null> {
    try {
      // Load label group config
      const projectRoot = path.join(__dirname, "../..");
      const configPath = path.join(projectRoot, "configs", "label_group_config.yaml");

      if (!fs.existsSync(configPath)) {
        console.log(`[Label Expansion] Config file not found: ${configPath}`);
        return null;
      }

      const configContent = fs.readFileSync(configPath, "utf-8");
      // Parse YAML manually since js-yaml is not available
      let labelGroups: Record<string, string> = {};
      try {
        // Simple YAML parsing for key: value pairs
        const lines = configContent.split("\n");
        for (const line of lines) {
          const match = line.match(/^\s*([^:]+):\s*(.+)$/);
          if (match) {
            labelGroups[match[1].trim()] = match[2].trim();
          }
        }
      } catch (e) {
        console.log(`[Label Expansion] Failed to parse config: ${e}`);
        return null;
      }

      // Create formatted string of label groups for the LLM
      const labelGroupList = Object.entries(labelGroups)
        .map(([key, value]) => `- ${key}: ${value}`)
        .join("\n");

      // Step 1: Ask LLM to identify relevant label group(s)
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

      // Parse label group identification
      let jsonMatch = (response.content as string).match(
        /```(?:json)?\s*(\{[\s\S]*?\})\s*```/
      );
      if (!jsonMatch) {
        jsonMatch = (response.content as string).match(/(\{[\s\S]*\})/);
      }

      if (!jsonMatch) {
        console.log(
          `[Label Expansion] Failed to parse label group identification`
        );
        return null;
      }

      const groupData = JSON.parse(jsonMatch[1]);
      const relevantGroups = groupData.relevant_groups || [];

      if (!relevantGroups || relevantGroups.length === 0) {
        console.log(`[Label Expansion] No relevant label groups identified`);
        return null;
      }

      console.log(
        `[Label Expansion] Identified label groups: ${relevantGroups.join(", ")}`
      );
      console.log(
        `[Label Expansion] Reasoning: ${groupData.reasoning || "N/A"}`
      );

      // Step 2: Retrieve labels from Qdrant for these groups
      const allLabels: any[] = [];
      for (const group of relevantGroups.slice(0, 3)) {
        try {
          const labelsResult = await getLabelsByGroup.invoke({ label_group: group, limit: 50 });
          const labelsJson = typeof labelsResult === 'string' ? labelsResult : (labelsResult as any).content;
          const labels = JSON.parse(labelsJson);
          allLabels.push(...labels);
          console.log(
            `[Label Expansion] Found ${labels.length} labels in group '${group}'`
          );
        } catch (e) {
          console.log(
            `[Label Expansion] Failed to retrieve labels for group '${group}': ${e}`
          );
        }
      }

      if (!allLabels || allLabels.length === 0) {
        console.log(
          `[Label Expansion] No labels found for the identified groups`
        );
        return null;
      }

      // Step 3: Ask LLM to select most relevant labels
      const labelsSummary = allLabels
        .slice(0, 100)
        .map(
          (label: any) =>
            `- ${label.name} (group: ${label.group || "N/A"}, type: ${
              label.type || "N/A"
            })`
        )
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
      // Note: These are simple JSON extraction calls, no system prompt needed
      const selectionResponse = await this.llm!.invoke(selectionMessages);

      // Parse label selection
      let selectionMatch = (selectionResponse.content as string).match(
        /```(?:json)?\s*(\{[\s\S]*?\})\s*```/
      );
      if (!selectionMatch) {
        selectionMatch = (selectionResponse.content as string).match(
          /(\{[\s\S]*\})/
        );
      }

      if (!selectionMatch) {
        console.log(`[Label Expansion] Failed to parse label selection`);
        return null;
      }

      const selectionData = JSON.parse(selectionMatch[1]);
      const selectedLabels = selectionData.selected_labels || [];

      if (!selectedLabels || selectedLabels.length === 0) {
        console.log(`[Label Expansion] No labels selected`);
        return null;
      }

      console.log(`[Label Expansion] Selected labels: ${selectedLabels.join(", ")}`);
      console.log(
        `[Label Expansion] Reasoning: ${selectionData.reasoning || "N/A"}`
      );

      // Step 4: Query entities with those labels
      const entitiesResult = await getEntitiesByLabels.invoke({ label_names: selectedLabels.join(", "), limit: 50 });
      const entitiesJson = typeof entitiesResult === 'string' ? entitiesResult : (entitiesResult as any).content;
      const entities = JSON.parse(entitiesJson);

      if (!entities || entities.length === 0) {
        console.log(
          `[Label Expansion] No entities found for selected labels`
        );
        return null;
      }

      console.log(`[Label Expansion] Found ${entities.length} entities`);

      // Extract canonical IDs
      const entityIds = (entities as any[])
        .filter((e: any) => e.canonical_id)
        .map((e: any) => e.canonical_id);

      if (!entityIds || entityIds.length === 0) {
        console.log(`[Label Expansion] No valid entity IDs found`);
        return null;
      }

      // Step 5: Build comprehensive strategies
      const strategies = this.buildComprehensiveStrategies(
        entityIds,
        [],
        [],
        "label_based_"
      );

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
      console.error(
        `[Label Expansion] Error during label group expansion: ${error}`
      );
      return null;
    }
  }

  /**
   * Build a fallback plan seeded by the top 20 most connected nodes.
   */
  private async createConnectivityFallbackPlan(): Promise<OrchestratorPlan> {
    try {
      // Query Neo4j for the top 20 most connected nodes
      const topNodesJson = await getTopConnectedNodesTool.invoke({});
      const topNodes = JSON.parse(topNodesJson);
      const topIds = (topNodes as any[])
        .filter((node: any) => node.canonical_id)
        .map((node: any) => node.canonical_id);

      console.log(`[Connectivity Fallback] Found ${topIds.length} top-connected nodes`);

      const strategies = this.buildComprehensiveStrategies(
        topIds,
        [],
        [],
        "top_connected_"
      );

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
  private createBasicPlanFromSteps(
    intermediateSteps: IntermediateStep[]
  ): OrchestratorPlan | null {
    const entities: string[] = [];
    const predicates: string[] = [];
    const communities: string[] = [];

    console.log(
      `[Orchestrator Debug] Extracting from ${intermediateSteps.length} tool calls`
    );

    // Extract information from tool outputs
    for (const { action, observation } of intermediateSteps) {
      const toolName = action?.name || "";

      try {
        const obsData = JSON.parse(observation);

        // Extract entities from get_canonical_entities results
        if (
          toolName.includes("canonical_entities") ||
          toolName.includes("get_canonical_entities")
        ) {
          if (Array.isArray(obsData)) {
            for (const item of obsData) {
              if (typeof item === "object" && item.canonical_id) {
                entities.push(item.canonical_id);
                console.log(
                  `  [extracted] entity: ${item.name} (${(item.canonical_id as string).substring(0, 8)}...)`
                );
              }
            }
          }
        }

        // Extract predicates from get_canonical_predicates results
        if (
          toolName.includes("canonical_predicates") ||
          toolName.includes("get_canonical_predicates")
        ) {
          if (Array.isArray(obsData)) {
            for (const item of obsData) {
              if (typeof item === "object" && item.canonical_id) {
                predicates.push(item.canonical_id);
                console.log(
                  `  [extracted] predicate: ${item.name} (${(item.canonical_id as string).substring(0, 8)}...)`
                );
              }
            }
          }
        }

        // Extract communities from get_community_metadata results
        if (toolName.includes("community_metadata")) {
          if (Array.isArray(obsData)) {
            for (const item of obsData) {
              if (typeof item === "object" && item.community_id) {
                communities.push(item.community_id);
                console.log(`  [extracted] community: ${item.community_id}`);
              }
            }
          }
        }

        // Extract community IDs from get_community_ids_from_relationships
        if (toolName.includes("get_community_ids_from_relationships")) {
          if (Array.isArray(obsData)) {
            for (const item of obsData) {
              if (typeof item === "string") {
                communities.push(item);
                console.log(`  [extracted] community: ${item}`);
              }
            }
          }
        }
      } catch (e) {
        console.log(
          `  [extraction error] ${toolName}: ${e}`
        );
      }
    }

    const entityList = [...new Set(entities)];
    const predicateList = [...new Set(predicates)];
    const communityList = [...new Set(communities)];

    console.log(
      `[Orchestrator Debug] Extracted: ${entityList.length} entities, ${predicateList.length} predicates, ${communityList.length} communities`
    );

    if (entityList.length === 0 && predicateList.length === 0) {
      console.log(
        `[Orchestrator Debug] No entities/predicates extracted from tool calls — trying label expansion fallback`
      );
      return null; // Signal to try label expansion
    }

    const strategies = this.buildComprehensiveStrategies(
      entityList,
      predicateList,
      communityList,
      "partial_match_"
    );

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