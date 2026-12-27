/**
 * Multi-agent workflow for knowledge graph reasoning.
 * 
 * Orchestrates the flow: Orchestrator → Workers (parallel) → Synthesizer
 * 
 * This module implements the complete multi-agent workflow including
 * orchestrator, worker, and synthesizer nodes.
 */

import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { OrchestratorAgent } from "../agents/orchestrator";
import { SynthesizerAgent } from "../agents/synthesizer";
import { WorkerAgent } from "../agents/worker";
import {
    PreProcessor,
    PreProcessorRunOptions,
    RetrievalRoute,
    getCommunityMetadataCached,
} from "../agents/preprocessor";
import { aggregateResults, writeEvidenceOnlyFile } from "../agents/aggregator";
import { toCommunityLocations, knownPlacesSummary, type CommunityLocation } from "../agents/location-resolver";
import { answerFromRegistry } from "../agents/registry-answer";
import { setMarkdownManager } from "../agents/tools/markdown-tools";
import { uploadAggregatedFile, fetchAggregatedFile } from "../agents/tools/aggregator-store";
import { getReasoningLLM } from "../utils/model-setup";
import { StopRequestedError } from "./stop";
import { cleanOptions, leadAgentEnabled, leadLimits, leadTools, runLeadAgent } from "./lead-agent";
import { createGraphFactsLookup } from "./graph-facts";
import { searchPassagesLive } from "./lead-deps";
import { formatChatHistory, trimChatHistory } from "../agents/synthesizer";
import {
    CLASSIFY_AND_EXPAND_SYSTEM_PROMPT,
    CLASSIFY_ROUTE_ADDENDUM,
    EXPAND_AND_ROUTE_SYSTEM_PROMPT,
} from "../prompts/preprocessor-prompts";
import {
    MultiAgentState,
    ChatTurn,
    PreviousTurnContext,
    createInitialState,
    updateStateFromOrchestrator,
    updateStateFromPreprocessor,
    updateStateFromWorker,
    updateStateFromAggregator,
    updateStateFromSynthesizer,
} from "./state";

/**
 * Streaming callback for real-time progress updates.
 */
export type StreamCallback = (event: {
    type: string;
    node?: string;
    message: string;
    details?: any;
}) => void | Promise<void>;

/**
 * Error types for tool call failures.
 */
enum ToolErrorType {
    CONNECTION_ERROR = "connection_error",
    TIMEOUT_ERROR = "timeout_error",
    VALIDATION_ERROR = "validation_error",
    EMPTY_RESULT = "empty_result",
    TOOL_EXECUTION_ERROR = "tool_execution_error",
    UNKNOWN_ERROR = "unknown_error",
}

/**
 * Structured error information for tool calls.
 */
interface ToolCallError {
    toolName: string;
    errorType: ToolErrorType;
    errorMessage: string;
    timestamp: string;
    step: string;
}

/**
 * Validate tool call results and detect errors.
 * 
 * @param result - Tool call result to validate
 * @param toolName - Name of the tool that was called
 * @returns Error information if validation fails, null otherwise
 */
function validateToolResult(result: any, toolName: string): ToolCallError | null {
    // Check for explicit error objects (from Neo4j tools)
    if (result && typeof result === "object" && "error" in result) {
        return {
            toolName: toolName,
            errorType: ToolErrorType.TOOL_EXECUTION_ERROR,
            errorMessage: String(result.error),
            timestamp: new Date().toISOString(),
            step: "unknown",
        };
    }

    // Check for error arrays
    if (Array.isArray(result) && result.length === 1 && result[0]?.error) {
        return {
            toolName: toolName,
            errorType: ToolErrorType.TOOL_EXECUTION_ERROR,
            errorMessage: String(result[0].error),
            timestamp: new Date().toISOString(),
            step: "unknown",
        };
    }

    // Check for empty results (might indicate failure)
    if (Array.isArray(result) && result.length === 0) {
        // Empty results might be valid for some queries, so we log as warning
        console.warn(`⚠️  Tool ${toolName} returned empty results`);
    }

    return null;
}

/**
 * Extract tool errors from agent message history.
 * 
 * @param messages - Array of messages from agent execution
 * @param step - Current workflow step
 * @returns Array of tool call errors found
 */
function extractToolErrors(messages: any[], step: string): ToolCallError[] {
    const errors: ToolCallError[] = [];

    for (const msg of messages) {
        // Check ToolMessage instances for errors
        if (msg.constructor?.name === "ToolMessage" && msg.content) {
            const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
            
            // Look for error indicators in tool message content
            if (content.includes("Error") || content.includes("error") || content.includes("failed")) {
                errors.push({
                    toolName: msg.name || "unknown",
                    errorType: ToolErrorType.TOOL_EXECUTION_ERROR,
                    errorMessage: content,
                    timestamp: new Date().toISOString(),
                    step,
                });
            }

            // Try to parse as JSON to check for error objects
            try {
                const parsed = JSON.parse(content);
                const validationError = validateToolResult(parsed, msg.name || "unknown");
                if (validationError) {
                    validationError.step = step;
                    errors.push(validationError);
                }
            } catch {
                // Not JSON, continue
            }
        }
    }

    return errors;
}

/**
 * Result of the classify+expand pre-step.
 */
interface ClassifyAndExpandResult {
    expandedQuery: string;
    isFollowupQuery: boolean;
    /** Only set when isFollowupQuery is true AND the most recent turn actually has reusable content. */
    reusableAggregatedS3Path?: string;
    /** When true, the query is too ambiguous to retrieve usefully — ask the user instead. */
    needsClarification?: boolean;
    /** The clarifying question to surface to the user when needsClarification is true. */
    clarificationQuestion?: string;
    /** 2-4 clickable replies to the clarifying question. */
    clarificationOptions?: string[];
    /**
     * "fast" = answer from evidence passages; "full" = graph pipeline;
     * "registry" = a question about the set of communities itself, answered
     * from metadata_registry (see agents/registry-answer.ts).
     */
    route: RetrievalRoute | "registry";
    /** Registry place names the question refers to (router's normalization). */
    places: string[];
}

/** FAST_PATH=off (or false/0) forces every question through the full pipeline. */
function fastPathEnabled(): boolean {
    const v = (process.env.FAST_PATH || "on").toLowerCase();
    return !["off", "false", "0", "no"].includes(v);
}

function parseRoute(v: unknown): RetrievalRoute | "registry" {
    if (v === "registry") return "registry";
    return v === "fast" && fastPathEnabled() ? "fast" : "full";
}

function parsePlaces(v: unknown): string[] {
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()).slice(0, 10) : [];
}

function parseJsonLoose(raw: string): any | null {
    const fenceMatch = raw.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
    let jsonText = fenceMatch ? fenceMatch[1] : raw.trim();
    if (!fenceMatch) {
        const first = jsonText.indexOf("{");
        const last = jsonText.lastIndexOf("}");
        if (first >= 0 && last > first) jsonText = jsonText.slice(first, last + 1);
    }
    try {
        return JSON.parse(jsonText);
    } catch {
        return null;
    }
}

/**
 * First message of a conversation: ONE LLM call that expands the query
 * (the job the preprocessor's own expansion call used to do), routes it
 * fast/full, and maps place mentions to registry spellings. Replaces that
 * expansion call, so routing adds no extra round trip.
 *
 * Any failure returns an empty expansion and route "full" — the
 * preprocessor then expands on its own exactly as before.
 */
async function expandAndRoute(
    userQuery: string,
    knownPlaces: string,
    llmProvider: string,
    llmModelPreprocessor: string
): Promise<ClassifyAndExpandResult> {
    try {
        const llm = await getReasoningLLM(llmProvider, llmModelPreprocessor, 0.3);
        const response = await llm.invoke([
            new SystemMessage({ content: EXPAND_AND_ROUTE_SYSTEM_PROMPT }),
            new HumanMessage({
                content:
                    `KNOWN PLACES:\n${knownPlaces || "(none listed)"}\n\n` +
                    `QUESTION: ${userQuery}`,
            }),
        ]);
        const parsed = parseJsonLoose((response.content as string) || "");
        if (!parsed) {
            console.warn("[ExpandAndRoute] Failed to parse JSON response, defaulting to full pipeline");
            return { expandedQuery: "", isFollowupQuery: false, route: "full", places: [] };
        }
        const result: ClassifyAndExpandResult = {
            expandedQuery: typeof parsed.expanded_query === "string" ? parsed.expanded_query : "",
            isFollowupQuery: false,
            route: parseRoute(parsed.route),
            places: parsePlaces(parsed.places),
        };
        console.log(`[ExpandAndRoute] route=${result.route} places=${JSON.stringify(result.places)}`);
        return result;
    } catch (error) {
        console.error("[ExpandAndRoute] Failed, defaulting to full pipeline:", error);
        return { expandedQuery: "", isFollowupQuery: false, route: "full", places: [] };
    }
}

/**
 * Classify+expand pre-step: runs BEFORE preprocessorNode, before any
 * retrieval starts.
 *
 * NEW NODE. Combines two jobs into ONE LLM call (when chat history
 * exists) rather than a separate classification call:
 *   1. Expand the current query for better retrieval recall (same job
 *      preprocessor.ts's own expandQuery does — skipped there when this
 *      pre-step already produced a result, see preprocessor.ts's
 *      preExpandedQuery param)
 *   2. Classify whether the current question is a follow-up that can be
 *      answered using ONLY what was already retrieved last turn, with NO
 *      new retrieval needed at all
 *
 * When there's no chat history (first message in a conversation), there
 * is nothing to be a follow-up OF — skips the LLM call entirely and
 * returns isFollowupQuery: false with the query expanded via the plain
 * QUERY_EXPANSION_SYSTEM_PROMPT path inside preprocessor.ts instead (i.e.
 * this function does nothing and preprocessor.ts does its own expansion,
 * exactly as before this feature existed).
 *
 * The actual SKIP decision (whether retrieval is actually bypassed) is
 * made by the caller (runMultiAgentWorkflow), not here — this function
 * only classifies and reports whether the most recent turn has a
 * reusableAggregatedS3Path at all. Even a true isFollowupQuery with no
 * reusable path available falls through to the normal full pipeline (see
 * runMultiAgentWorkflow's routing) — never skip retrieval with nothing
 * concrete to substitute for it.
 */
async function classifyAndExpandNode(
    userQuery: string,
    previousTurns: PreviousTurnContext[],
    llmProvider: string,
    llmModelPreprocessor: string,
    knownPlaces: string = ""
): Promise<ClassifyAndExpandResult> {
    if (!previousTurns.length) {
        // Nothing to be a follow-up of — expand + route in one call.
        return expandAndRoute(userQuery, knownPlaces, llmProvider, llmModelPreprocessor);
    }

    const mostRecentTurn = previousTurns[0]; // fetchClassifyLookback returns newest-first
    const previousTurnSummary = previousTurns
        .map((t, i) => `Turn -${i + 1}:\nUser: ${t.userInput}\nAssistant: ${t.aiAnswer.substring(0, 500)}${t.aiAnswer.length > 500 ? "..." : ""}`)
        .join("\n\n");

    try {
        const llm = await getReasoningLLM(llmProvider, llmModelPreprocessor, 0.1);
        const messages = [
            new SystemMessage({ content: CLASSIFY_AND_EXPAND_SYSTEM_PROMPT + CLASSIFY_ROUTE_ADDENDUM }),
            new HumanMessage({
                content:
                    `KNOWN PLACES:\n${knownPlaces || "(none listed)"}\n\n` +
                    `PREVIOUS TURN(S) (most recent first):\n${previousTurnSummary}\n\n` +
                    `CURRENT QUESTION: ${userQuery}`,
            }),
        ];
        const response = await llm.invoke(messages);
        const raw = (response.content as string) || "";

        let parsed: {
            expanded_query?: string;
            reasoning?: string;
            is_followup?: boolean;
            needs_clarification?: boolean;
            clarification_question?: string;
            clarification_options?: string[];
            route?: string;
            places?: string[];
        } | null = null;
        const fenceMatch = raw.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
        const jsonText = fenceMatch ? fenceMatch[1] : raw.trim();
        try {
            parsed = JSON.parse(jsonText);
        } catch {
            console.warn("[ClassifyAndExpand] Failed to parse JSON response, treating as not-a-followup:", raw.substring(0, 200));
        }

        const isFollowupQuery = !!parsed?.is_followup;
        const expandedQuery = parsed?.expanded_query || "";
        const needsClarification = !!parsed?.needs_clarification;
        const clarificationQuestion = parsed?.clarification_question || "";
        const clarificationOptions = cleanOptions(parsed?.clarification_options);

        // Only offer a reusable path if the model says this IS a
        // follow-up AND the most recent turn genuinely has one on
        // record. A follow-up classification with nothing to reuse
        // still falls through to the full pipeline (see
        // runMultiAgentWorkflow's routing) — this function just reports
        // what's available, it doesn't decide the fallback.
        const reusableAggregatedS3Path =
            isFollowupQuery && mostRecentTurn.aggregatedS3Path ? mostRecentTurn.aggregatedS3Path : undefined;

        if (needsClarification) {
            console.log(`[ClassifyAndExpand] Clarification needed: "${clarificationQuestion}"`);
        }

        const route = parseRoute(parsed?.route);
        const places = parsePlaces(parsed?.places);
        console.log(`[ClassifyAndExpand] followup=${isFollowupQuery} route=${route} places=${JSON.stringify(places)}`);

        return { expandedQuery, isFollowupQuery, reusableAggregatedS3Path, needsClarification, clarificationQuestion, clarificationOptions, route, places };
    } catch (error) {
        // Non-fatal — any failure here just means "treat as a new
        // question, run the full pipeline", never a thrown error that
        // would break the request. Classification is purely an
        // optimization; its failure must not affect correctness.
        console.error("[ClassifyAndExpand] Failed, defaulting to full pipeline:", error);
        return { expandedQuery: "", isFollowupQuery: false, route: "full", places: [] };
    }
}

/**
 * PreProcessor node: Runs 9-step pipeline before orchestrator.
 *
 * Expands query, searches evidence, filters with LLM, resolves canonical IDs.
 * Non-fatal: on failure, orchestrator falls back to original ReAct behavior.
 *
 * @param state - Current workflow state
 * @param streamCallback - Optional callback for streaming progress updates
 * @param preExpandedQuery - Optional, already-expanded query from
 *   classifyAndExpandNode (only set when chat history existed and that
 *   pre-step's LLM call succeeded) — passed straight through to
 *   preprocessor.run() so it skips its own redundant expansion call.
 * @returns Updated state with pre-processor results
 */
export async function preprocessorNode(
    state: MultiAgentState,
    streamCallback?: StreamCallback,
    preExpandedQuery?: string,
    options: PreProcessorRunOptions = {}
): Promise<MultiAgentState> {

    await streamCallback?.({
        type: "node_start",
        node: "preprocessor",
        message: "Pre-processing query...",
    });

    try {
        let updatedState = { ...state, currentStep: "preprocessor_running" };

        const preprocessor = new PreProcessor(
            updatedState.llmProvider,
            process.env.PREPROCESSING_MODEL || process.env.WORKER_MODEL || "gpt-4o-mini"
        );

        const result = await preprocessor.run(updatedState.userQuery, preExpandedQuery, options);
        updatedState = updateStateFromPreprocessor(updatedState, result);

        console.log(`\n  ✅ Pre-processor complete:\n     - Query type: ${updatedState.preprocessor_query_type}\n     - Entity IDs: ${updatedState.preprocessor_entity_ids.length}\n     - Predicate IDs: ${updatedState.preprocessor_predicate_ids.length}\n     - Community IDs: ${updatedState.preprocessor_community_ids.length}\n     - Needs pathing: ${updatedState.preprocessor_needs_pathing}\n     - Needs community: ${updatedState.preprocessor_needs_community}`);

        await streamCallback?.({
            type: "node_complete",
            node: "preprocessor",
            message: "Pre-processor complete",
            details: {
                queryType: updatedState.preprocessor_query_type,
                entityIds: updatedState.preprocessor_entity_ids.length,
                predicateIds: updatedState.preprocessor_predicate_ids.length,
            },
        });

        return updatedState;

    } catch (error) {
        console.log(`\n  ⚠️  Pre-processor failed: ${error}`);
        console.log("     Orchestrator will use original ReAct flow");

        await streamCallback?.({
            type: "node_progress",
            node: "preprocessor",
            message: `Pre-processor fallback: ${error instanceof Error ? error.message : String(error)}`,
        });

        return {
            ...state,
            currentStep: "preprocessor_fallback",
        };
    }
}

/**
 * Orchestrator node: Analyzes query and plans strategies.
 * 
 * This is the first node in the multi-agent workflow. It:
 * 1. Initializes the orchestrator agent with the configured LLM
 * 2. Analyzes the user query to identify entities, predicates, and communities
 * 3. Plans up to 5 diverse query strategies for worker agents to execute
 * 4. Updates the workflow state with the planned strategies
 * 
 * @param state - Current workflow state
 * @param streamCallback - Optional callback for streaming progress updates
 * @returns Updated state with strategies and metadata
 */
export async function orchestratorNode(
    state: MultiAgentState,
    streamCallback?: StreamCallback
): Promise<MultiAgentState> {

    const toolErrors: ToolCallError[] = [];

    // Stream start event
    await streamCallback?.(  {
        type: "node_start",
        node: "orchestrator",
        message: "Orchestrating strategies...",
    });

    try {
        // Update current step
        const updatedState = { ...state, currentStep: "orchestrator_running" };

        // Initialize orchestrator agent with error handling
        let orchestrator: OrchestratorAgent;
        try {
            orchestrator = new OrchestratorAgent(
                updatedState.llmProvider,
                updatedState.llmModelOrchestrator,
            );
            await orchestrator.initialize();
        } catch (initError) {
            console.error(`\n❌ Failed to initialize orchestrator agent:`);
            console.error(`   Provider: ${updatedState.llmProvider}`);
            console.error(`   Model: ${updatedState.llmModelOrchestrator}`);
            console.error(`   Error: ${initError instanceof Error ? initError.message : String(initError)}`);
            
            throw new Error(`Orchestrator initialization failed: ${initError instanceof Error ? initError.message : String(initError)}`);
        }

        // Analyze user query and plan strategies
        console.log(`\nAnalyzing query: "${updatedState.userQuery}"`);

        await streamCallback?.({
            type: "node_progress",
            node: "orchestrator",
            message: "Analyzing query and planning strategies...",
        });

        // Use context-aware planning if pre-processor resolved IDs
        const hasPreprocessorResults =
            (updatedState as any).preprocessor_entity_ids?.length > 0 ||
            (updatedState as any).preprocessor_predicate_ids?.length > 0;

        let result: any;
        try {
            if (hasPreprocessorResults) {
                result = await orchestrator.analyzeAndPlanWithContext(updatedState);
            } else {
                result = await orchestrator.analyzeAndPlan(updatedState.userQuery, updatedState.chatHistory);
            }
        } catch (planError) {
            console.error(`\n❌ Failed to analyze and plan:`);
            console.error(`   Error: ${planError instanceof Error ? planError.message : String(planError)}`);
            
            // Check if this is a tool call error
            if (planError instanceof Error && planError.message.includes("tool")) {
                toolErrors.push({
                    toolName: "orchestrator_tools",
                    errorType: ToolErrorType.TOOL_EXECUTION_ERROR,
                    errorMessage: planError.message,
                    timestamp: new Date().toISOString(),
                    step: "orchestrator",
                });
            }
            
            throw planError;
        }

        // Validate result structure
        if (!result || typeof result !== "object") {
            console.error(`\n❌ Invalid orchestrator result:`);
            console.error(`   Expected object, got: ${typeof result}`);
            
            throw new Error(`Orchestrator returned invalid result: ${JSON.stringify(result)}`);
        }

        // Check for tool errors in the result
        if (result.messages) {
            const errors = extractToolErrors(result.messages, "orchestrator");
            toolErrors.push(...errors);
            
            if (errors.length > 0) {
                console.warn(`\n⚠️  Detected ${errors.length} tool error(s) during orchestration:`);
                errors.forEach(err => {
                    console.warn(`   - ${err.toolName}: ${err.errorMessage}`);
                });
            }
        }

        // Validate strategies
        if (!result.strategies || !Array.isArray(result.strategies)) {
            console.warn(`\n⚠️  No strategies found in orchestrator result`);
            result.strategies = [];
        } else if (result.strategies.length === 0) {
            console.warn(`\n⚠️  Orchestrator planned 0 strategies`);
            console.warn(`   This might indicate tool failures or query understanding issues`);
        }

        // Update state with orchestrator results
        const finalState = updateStateFromOrchestrator(updatedState, result);

        // Attach tool errors to state for tracking
        if (toolErrors.length > 0) {
            finalState.error = finalState.error 
                ? `${finalState.error}; Tool errors: ${toolErrors.map(e => e.toolName).join(", ")}`
                : `Tool call warnings in orchestrator: ${toolErrors.map(e => e.toolName).join(", ")}`;
        }

        // Log orchestrator completion summary
        console.log(`\n✅ Orchestrator complete: Entities=${finalState.entitiesFound.length}, Predicates=${finalState.predicatesFound.length}, Communities=${finalState.communitiesIdentified.length}, Resolution=${finalState.resolutionMethod || "unknown"}, Strategies=${finalState.strategies.length}, ToolErrors=${toolErrors.length}`);

        // Log each strategy
        if (finalState.strategies.length > 0) {
            finalState.strategies.forEach((strategy, index) => console.log(`   ${index + 1}. ${strategy.name}`));
        }

        // Stream completion
        await streamCallback?.({
            type: "node_complete",
            node: "orchestrator",
            message: `Orchestrator complete: ${finalState.strategies.length} strategies planned`,
            details: {
                entitiesFound: finalState.entitiesFound.length,
                predicatesFound: finalState.predicatesFound.length,
                communitiesIdentified: finalState.communitiesIdentified.length,
                strategies: finalState.strategies.map(s => s.name),
            },
        });

        return finalState;

    } catch (error) {
        console.error(`\n❌ Orchestrator error: ${error}`);
        
        // Provide detailed error context
        let errorMessage = `Orchestrator failed: ${error instanceof Error ? error.message : String(error)}`;
        if (toolErrors.length > 0) {
            errorMessage += `\nTool errors: ${toolErrors.map(e => `${e.toolName}: ${e.errorMessage}`).join("; ")}`;
        }
        
        return {
            ...state,
            status: "error",
            error: errorMessage,
            currentStep: "orchestrator_error",
        };
    }
}

/**
 * Decision node after orchestrator.
 * 
 * Determines the next step in the workflow based on orchestrator results:
 * - If error occurred: END workflow
 * - If no strategies planned: Skip to synthesizer
 * - Otherwise: Proceed to workers
 * 
 * @param state - Current workflow state
 * @returns Next node name or "END"
 */
export function shouldContinueAfterOrchestrator(state: MultiAgentState): string {
    if (state.status === "error") {
        console.log("⚠️  Error detected, ending workflow");
        return "END";
    }

    if (!state.strategies || state.strategies.length === 0) {
        console.log("⚠️  No strategies planned, skipping to synthesizer");
        return "synthesizer";
    }

    return "workers";
}

/**
 * Workers node: Execute strategies in parallel.
 * 
 * NOTE: This is a placeholder implementation. The actual worker agent logic
 * needs to be implemented in agents/worker.ts based on the Python version.
 * 
 * @param state - Current workflow state
 * @param streamCallback - Optional callback for streaming progress updates
 * @returns Updated state with query results
 */
export async function workersNode(
    state: MultiAgentState,
    streamCallback?: StreamCallback
): Promise<MultiAgentState> {

    const workerErrors: ToolCallError[] = [];

    // Stream start event
    await streamCallback?.({
        type: "node_start",
        node: "workers",
        message: `Starting ${state.strategies?.length || 0} worker agents...`,
    });

    try {
        let updatedState = { ...state, currentStep: "workers_running" };
        const strategies = state.strategies || [];

        if (strategies.length === 0) {
            console.log("⚠️  No strategies to execute");
            return updatedState;
        }

        const workerPromises = strategies.map(async (strategy, index) => {
            try {
                
                // Stream worker start
                await streamCallback?.({
                    type: "node_progress",
                    node: "workers",
                    message: `Worker ${index + 1}/${strategies.length}: ${strategy.name}`,
                    details: { strategy: strategy.name, workerIndex: index + 1 },
                });
                
                // Validate strategy has required data — check BOTH the new
                // tool-shaped spec (entity_ids/predicate_ids directly on
                // the spec) and the legacy approach-shaped strategy
                // (canonicalIds.entities/predicates), matching worker.ts's
                // normalize() dual-shape handling. The previous version
                // only ever checked canonicalIds, so it warned "no
                // canonical IDs" on every new-style spec regardless of
                // whether entity_ids actually had content.
                const hasNewShapeIds =
                    (strategy.entity_ids?.length ?? 0) > 0 || (strategy.predicate_ids?.length ?? 0) > 0;
                const legacyIds = strategy.canonicalIds ?? strategy.canonical_ids;
                const hasLegacyShapeIds =
                    (legacyIds?.entities?.length ?? 0) > 0 || (legacyIds?.predicates?.length ?? 0) > 0;
                const isCommunityExploreTool =
                    strategy.tool === "community_explore" || strategy.approach === "community_exploration";

                if (!hasNewShapeIds && !hasLegacyShapeIds && !isCommunityExploreTool) {
                    console.warn(`   [Worker ${index + 1}] ⚠️  Strategy has no canonical IDs`);

                    workerErrors.push({
                        toolName: `worker_${strategy.name}`,
                        errorType: ToolErrorType.VALIDATION_ERROR,
                        errorMessage: "Strategy has no entities or predicates to query",
                        timestamp: new Date().toISOString(),
                        step: "workers",
                    });
                }

                // Execute worker strategy with requestId for file isolation
                const worker = new WorkerAgent();
                const result = await worker.executeStrategy(
                    strategy,
                    updatedState.userQuery,
                    updatedState.requestId
                );
                                
                return result;
                
            } catch (workerError) {
                console.error(`   [Worker ${index + 1}] ❌ Failed: ${workerError}`);
                
                workerErrors.push({
                    toolName: `worker_${strategy.name}`,
                    errorType: ToolErrorType.TOOL_EXECUTION_ERROR,
                    errorMessage: workerError instanceof Error ? workerError.message : String(workerError),
                    timestamp: new Date().toISOString(),
                    step: "workers",
                });
                
                // Return partial failure result
                return {
                    strategyName: strategy.name,
                    status: "failed",
                    error: workerError instanceof Error ? workerError.message : String(workerError),
                    markdownFile: null,
                    resultsCount: 0,
                };
            }
        });

        // Wait for all workers with proper error handling
        let results: any[];
        try {
            results = await Promise.all(workerPromises);
        } catch (promiseError) {
            console.error(`\n❌ Unexpected error in parallel worker execution: ${promiseError}`);
            throw new Error(`Worker parallel execution failed: ${promiseError instanceof Error ? promiseError.message : String(promiseError)}`);
        }

        // Update state with all results (including failures)
        for (const result of results) {
            updatedState = updateStateFromWorker(updatedState, result);
        }

        // Determine if we have enough successful results to continue
        const successCount = results.filter(r => r.status === "success").length;
        const failedCount = results.filter(r => r.status === "failed").length;
        
        console.log(`\n✅ Workers complete:\n   - Successful: ${successCount}/${strategies.length}\n   - Failed: ${failedCount}\n   - Tool errors: ${workerErrors.length}\n   - Total results: ${updatedState.totalResultsCount}\n   - Markdown files: ${updatedState.markdownFiles.length}`);

        // Stream completion
        await streamCallback?.({
            type: "node_complete",
            node: "workers",
            message: `Workers complete: ${successCount}/${strategies.length} successful`,
            details: {
                successful: successCount,
                failed: failedCount,
                totalResults: updatedState.totalResultsCount,
            },
        });

        // Log detailed error information
        if (workerErrors.length > 0) {
            console.warn(`\n⚠️  Worker tool errors:`);
            workerErrors.forEach(err => {
                console.warn(`   - ${err.toolName} (${err.errorType}): ${err.errorMessage}`);
            });
        }

        // If all workers failed, mark as error
        if (successCount === 0 && strategies.length > 0) {
            console.error(`\n❌ All workers failed - cannot proceed`);
            
            return {
                ...updatedState,
                status: "error",
                error: `All ${strategies.length} workers failed. Tool errors: ${workerErrors.map(e => e.toolName).join(", ")}`,
                currentStep: "workers_all_failed",
            };
        }

        // Partial success - add warning to error field
        if (failedCount > 0) {
            updatedState.error = updatedState.error
                ? `${updatedState.error}; ${failedCount} workers failed`
                : `${failedCount}/${strategies.length} workers failed, continuing with partial results`;
        }

        return updatedState;

    } catch (error) {
        console.error(`\n❌ Workers catastrophic error: ${error}`);
        
        let errorMessage = `Workers failed: ${error instanceof Error ? error.message : String(error)}`;
        if (workerErrors.length > 0) {
            errorMessage += `\nTool errors: ${workerErrors.map(e => `${e.toolName}: ${e.errorMessage}`).join("; ")}`;
        }
        
        return {
            ...state,
            status: "error",
            error: errorMessage,
            currentStep: "workers_error",
        };
    }
}

/**
 * Decision node after workers.
 *
 * @param state - Current workflow state
 * @returns Next node name or "END"
 */
export function shouldContinueAfterWorkers(state: MultiAgentState): string {
    if (state.status === "error") {
        console.log("⚠️  Error detected, ending workflow");
        return "END";
    }

    return "aggregator";
}

/**
 * Aggregator node: Deduplicate, rank, and group worker results by
 * community.
 *
 * NEW NODE — the previous TS architecture had no aggregator step at all;
 * workers fed directly into the synthesizer's own ReAct read_query_results
 * tool, which read raw, unranked, undeduplicated JSON blocks. This node
 * runs aggregateResults (see agents/aggregator.ts) to produce ONE ranked,
 * deduplicated, community-grouped markdown file that the simplified
 * synthesizer reads directly.
 *
 * Calls setMarkdownManager(state.requestId) before invoking
 * aggregateResults — REQUIRED, not optional: aggregator.ts reads/writes
 * through markdown-tools.ts's singleton manager, while worker.ts
 * constructs its OWN per-call MarkdownToolsManager(basePath) scoped to
 * /tmp/{requestId}/query_results. Without this call, the aggregator would
 * read from the request-naive default path and never find the worker's
 * actual files when requestId is set — the exact same pattern
 * synthesizerNode already uses below, just one node earlier in the
 * pipeline now.
 *
 * @param state - Current workflow state
 * @param streamCallback - Optional callback for streaming progress updates
 * @returns Updated state with aggregatedFilepath/aggregatedResultCount
 */
export async function aggregatorNode(
    state: MultiAgentState,
    streamCallback?: StreamCallback
): Promise<MultiAgentState> {

    await streamCallback?.({
        type: "node_start",
        node: "aggregator",
        message: "Aggregating and ranking worker results...",
    });

    try {
        const updatedState = { ...state, currentStep: "aggregator_running" };

        // Set up markdown manager with requestId-based path BEFORE
        // reading — see function docstring above for why this is required.
        if (updatedState.requestId) {
            console.log(`\n📁 Configuring markdown manager for request: ${updatedState.requestId}`);
            setMarkdownManager(updatedState.requestId);
        }

        if (updatedState.markdownFiles.length === 0) {
            console.log("  ⚠️  No markdown files to aggregate");
            const finalState = updateStateFromAggregator(updatedState, { filepath: null, result_count: 0 });

            await streamCallback?.({
                type: "node_complete",
                node: "aggregator",
                message: "Aggregator complete: no results to aggregate",
                details: { resultCount: 0 },
            });

            return finalState;
        }

        const result = await aggregateResults(
            updatedState.markdownFiles,
            updatedState.userQuery,
            updatedState.preprocessor_entity_details,
            updatedState.preprocessor_predicate_details,
            updatedState.preprocessor_chunk_texts,
            updatedState.preprocessor_community_labels,
            updatedState.preprocessor_chunk_details
        );

        let finalState = updateStateFromAggregator(updatedState, result);

        // Persist this turn's aggregated content to S3, so a LATER turn's
        // follow-up question can reuse it without re-running retrieval
        // (see classifyAndExpandNode / runMultiAgentWorkflow's
        // skip-retrieval branch). Best-effort: requires both a successful
        // local aggregation (result.filepath set) and chatSessionId/
        // chatTime having been threaded through from index.ts — silently
        // skipped (aggregatedS3Path stays null) otherwise, never blocks
        // or fails this turn's own answer.
        if (result.filepath && updatedState.chatSessionId && updatedState.chatTime) {
            const s3Key = await uploadAggregatedFile(
                result.filepath,
                updatedState.chatSessionId,
                updatedState.chatTime
            );
            if (s3Key) {
                finalState = { ...finalState, aggregatedS3Path: s3Key };
            }
        }

        console.log(`\n✅ Aggregator complete:\n   - Input files: ${updatedState.markdownFiles.length}\n   - Unique results: ${finalState.aggregatedResultCount}\n   - Output file: ${finalState.aggregatedFilepath || "(none — no results)"}\n   - S3 path: ${finalState.aggregatedS3Path || "(not persisted)"}`);

        await streamCallback?.({
            type: "node_complete",
            node: "aggregator",
            message: `Aggregator complete: ${finalState.aggregatedResultCount} unique results`,
            details: {
                resultCount: finalState.aggregatedResultCount,
                filepath: finalState.aggregatedFilepath,
            },
        });

        return finalState;
    } catch (error) {
        console.error(`\n❌ Aggregator error: ${error}`);

        return {
            ...state,
            status: "error",
            error: `Aggregator failed: ${error instanceof Error ? error.message : String(error)}`,
            currentStep: "aggregator_error",
        };
    }
}

/**
 * Decision node after aggregator. Errors end the workflow; otherwise
 * always proceed to synthesizer — even a zero-result aggregation needs
 * the synthesizer's no-results response (see synthesizerNode /
 * SynthesizerAgent.synthesizeAnswer's noResultsResponse).
 *
 * @param state - Current workflow state
 * @returns Next node name or "END"
 */
export function shouldContinueAfterAggregator(state: MultiAgentState): string {
    if (state.status === "error") {
        console.log("⚠️  Error detected, ending workflow");
        return "END";
    }

    return "synthesizer";
}

/**
 * Synthesizer node: Generate final answer.
 *
 * Uses the SynthesizerAgent to read the aggregator's single ranked,
 * deduplicated, community-grouped markdown file (state.aggregatedFilepath)
 * and generate a comprehensive natural language answer. UNLIKE the
 * previous architecture, this node does NOT call setMarkdownManager —
 * synthesizer.ts reads aggregatedFilepath directly via fs.readFile, with
 * no dependency on markdown-tools.ts's manager singleton at all.
 *
 * Uses the SynthesizerAgent to read the aggregator's single ranked,
 * deduplicated, community-grouped markdown file (state.aggregatedFilepath)
 * and generate a comprehensive natural language answer. UNLIKE the
 * previous architecture, this node does NOT call setMarkdownManager —
 * synthesizer.ts reads aggregatedFilepath directly via fs.readFile, with
 * no dependency on markdown-tools.ts's manager singleton at all.
 *
 * @param state - Current workflow state
 * @param streamCallback - Optional callback for streaming progress updates
 * @param chatHistoryPromise - In-flight chat-history fetch (see index.ts's
 *   fetchChatContext), started before the workflow began and awaited HERE
 *   for the first time — this is the one place that actually needs the
 *   resolved history, so it's the one place that pays for waiting on it,
 *   by which point (after preprocessor/orchestrator/workers/aggregator
 *   have all run) the fetch has almost certainly already finished in the
 *   background. Falls back to state.chatHistory (already resolved, or [])
 *   if no promise was given — keeps back-compat callers working.
 * @returns Updated state with final answer
 */
export async function synthesizerNode(
    state: MultiAgentState,
    streamCallback?: StreamCallback,
    chatHistoryPromise?: Promise<ChatTurn[]>
): Promise<MultiAgentState> {

    const synthesizerErrors: ToolCallError[] = [];

    // Stream start event
    await streamCallback?.({
        type: "node_start",
        node: "synthesizer",
        message: "Synthesizing final answer...",
    });

    try {
        const updatedState = { ...state, currentStep: "synthesizer_running" };

        // Validate we have data to synthesize. aggregatedFilepath being
        // null is the AUTHORITATIVE no-results signal (the aggregator
        // never writes a file when it found zero results) — this check is
        // for logging/error-tracking purposes only; synthesizer.ts's own
        // synthesizeAnswer already handles a null aggregatedFilepath
        // correctly by returning its no-results response, so this is not
        // a short-circuit, just additional diagnostic context.
        if (!updatedState.aggregatedFilepath) {
            console.warn(`\n⚠️  No aggregated results to synthesize:`);
            console.warn(`   - Aggregated filepath: none`);
            console.warn(`   - Total worker results: ${updatedState.totalResultsCount}`);
            console.warn(`   - This might indicate upstream worker/aggregator issues, or a genuine no-data answer`);

            if (updatedState.strategies.length > 0 && updatedState.totalResultsCount > 0) {
                // Strategies ran AND produced results, but the aggregator
                // still found nothing usable — worth flagging distinctly
                // from "no strategies ran at all".
                synthesizerErrors.push({
                    toolName: "synthesizer_input_validation",
                    errorType: ToolErrorType.EMPTY_RESULT,
                    errorMessage: `Aggregator produced no output despite ${updatedState.totalResultsCount} worker results`,
                    timestamp: new Date().toISOString(),
                    step: "synthesizer",
                });
            }
        }

        // Initialize synthesizer agent with model parameters from state
        // (passed through runMultiAgentWorkflow params)
        const synthesizerAgent = new SynthesizerAgent(
            state.llmProvider,
            state.llmModelSynthesizer,
            0.3 // temperature for synthesis
        );

        // Resolve chat history HERE — the first and only point that
        // actually awaits the fetch index.ts kicked off before the
        // workflow started. By now preprocessor/orchestrator/workers/
        // aggregator have all already run, so this await is expected to
        // resolve near-instantly in the common case rather than adding
        // fresh latency.
        let resolvedChatHistory = state.chatHistory;
        if (chatHistoryPromise) {
            try {
                resolvedChatHistory = await chatHistoryPromise;
            } catch (e) {
                console.error(`\n⚠️  Chat history fetch failed, proceeding without it: ${e}`);
                resolvedChatHistory = [];
            }
        }

        // Run synthesizer — passes aggregatedFilepath (not markdownFiles)
        // and the resolved chat history. strategies is passed through for
        // metadata only.
        // A question about several/all communities must cover each of them
        // (see agents/coverage.ts); labels let the answer name them.
        const coverageIds = state.preprocessor_coverage_community_ids || [];
        const result = await synthesizerAgent.synthesizeAnswer(
            state.userQuery,
            state.aggregatedFilepath,
            resolvedChatHistory,
            // Labels always: the answer names villages readably, and the
            // opening gets the registry list.
            { communityIds: coverageIds.length >= 2 ? coverageIds : [], labels: state.preprocessor_community_labels || {} },
            // Several communities: one agent per community, then the opening.
            async (p) => {
                await streamCallback?.({
                    type: "node_progress",
                    node: "synthesizer",
                    message:
                        p.stage === "communities"
                            ? `Writing each community's part (${p.done}/${p.total})...`
                            : `Writing the overview across ${p.total} communities...`,
                    details: { stage: p.stage, done: p.done, total: p.total },
                });
            }
        );

        // Update state with synthesizer results
        const finalState = updateStateFromSynthesizer(updatedState, result);

        console.log(`\n✅ Synthesizer complete:\n   - Files read: ${finalState.filesRead}\n   - Results analyzed: ${finalState.resultsAnalyzed}\n   - Answer quality: ${finalState.synthesisQuality}\n   - Tool errors encountered: ${synthesizerErrors.length}`);

        // Log warnings if synthesis quality is poor
        if (result.synthesisQuality === "poor") {
            console.warn(`\n⚠️  Synthesis quality is poor due to insufficient data`);
        }

        // Stream completion
        await streamCallback?.({
            type: "node_complete",
            node: "synthesizer",
            message: "Synthesis complete",
            details: {
                quality: finalState.synthesisQuality,
                filesRead: finalState.filesRead,
                resultsAnalyzed: finalState.resultsAnalyzed,
            },
        });

        return finalState;

    } catch (error) {
        console.error(`\n❌ Synthesizer error: ${error}`);
        
        let errorMessage = `Synthesizer failed: ${error instanceof Error ? error.message : String(error)}`;
        if (synthesizerErrors.length > 0) {
            errorMessage += `\nTool errors: ${synthesizerErrors.map(e => `${e.toolName}: ${e.errorMessage}`).join("; ")}`;
        }
        
        return {
            ...state,
            status: "error",
            error: errorMessage,
            currentStep: "synthesizer_error",
        };
    }
}

/**
 * Run the complete multi-agent reasoning workflow.
 * 
 * Executes the workflow: Orchestrator → Workers (parallel) → Synthesizer
 * 
 * @param userQuery - The user's question
 * @param llmProvider - LLM provider to use (default: "openai")
 * @param llmModelOrchestrator - Model for orchestrator (default: "gpt-4")
 * @param llmModelWorker - Model for workers (default: "gpt-4")
 * @param llmModelSynthesizer - Model for synthesizer (default: "gpt-4")
 * @param qdrantUrl - Qdrant server URL
 * @param qdrantApiKey - Qdrant API key
 * @param neo4jUri - Neo4j server URI
 * @param neo4jUser - Neo4j username
 * @param neo4jPassword - Neo4j password
 * @param streamCallback - Optional callback for streaming progress updates
 * @returns Final state with answer and metadata
 */
export async function runMultiAgentWorkflow(params: {
    userQuery: string;
    requestId?: string;
    // Generated once in index.ts before the workflow starts — see
    // state.ts's chatSessionId/chatTime fields for why these must be the
    // SAME values used later for the S3 upload key and the DynamoDB
    // persist, not recomputed at each point.
    chatSessionId?: string;
    chatTime?: string;
    /**
     * DEPRECATED — pre-resolved history, kept only so any caller that
     * hasn't migrated to chatHistoryPromise still works (e.g. tests
     * that construct state directly). New callers should use
     * chatHistoryPromise instead; if both are given, chatHistoryPromise
     * wins for the synthesizer step.
     */
    chatHistory?: ChatTurn[];
    /**
     * In-flight chat-history fetch (see index.ts's fetchChatContext),
     * NOT awaited here — only synthesizerNode awaits it, right before
     * it's actually needed. This lets the fetch (and, on a digest cache
     * miss, its LLM summarization call) run CONCURRENTLY with
     * preprocessor/orchestrator/workers/aggregator, none of which read
     * chat history. state.chatHistory itself starts as [] (or whatever
     * chatHistory above was, for back-compat callers) and is NOT
     * updated by this promise — only the local variable passed into
     * synthesizerNode is. The orchestrator's ReAct fallback path (the
     * only other consumer of chat history) reads state.chatHistory
     * synchronously and will see [] if it runs before this promise
     * resolves — accepted tradeoff, since that path doesn't depend on
     * conversational context the way the synthesizer does.
     */
    chatHistoryPromise?: Promise<ChatTurn[]>;
    /**
     * Last few real turns (newest first), AWAITED already by index.ts
     * before this function is called — used by classifyAndExpandNode to
     * decide whether the current question is a follow-up that can skip
     * retrieval entirely. Separate from chatHistory/chatHistoryPromise
     * above (which serve the SYNTHESIZER's prompt, not this routing
     * decision) — see index.ts's fetchClassifyLookback.
     */
    previousTurns?: PreviousTurnContext[];
    llmProvider?: string;
    llmModelOrchestrator?: string;
    llmModelWorker?: string;
    llmModelSynthesizer?: string;
    qdrantUrl?: string;
    qdrantApiKey?: string;
    neo4jUri?: string;
    neo4jUser?: string;
    neo4jPassword?: string;
    streamCallback?: StreamCallback;
    /**
     * Plan mode: never take the fast path, so the planner that runs after
     * this workflow (see index.ts) gets the full graph evidence to plan from.
     */
    forceFullRoute?: boolean;
    /**
     * Resolves true once the user pressed Stop (see workflows/stop.ts). Checked
     * before each step; a stop throws StopRequestedError out of the workflow.
     */
    shouldStop?: () => Promise<boolean>;
}): Promise<MultiAgentState> {
    const stopPoint = async () => {
        if (await params.shouldStop?.()) throw new StopRequestedError();
    };

    if (params.requestId) {
        console.log(`Request ID: ${params.requestId}\nUserQuery: ${params.userQuery}\nChatSessionId: ${params.chatSessionId}\nChatTime: ${params.chatTime}\n`);
    } else {
        console.log(`UserQuery: ${params.userQuery}\nChatSessionId: ${params.chatSessionId}\nChatTime: ${params.chatTime}\n`);
    }

    const llmProvider = params.llmProvider || process.env.REASONING_PROVIDER || "openai";
    const llmModelPreprocessor = process.env.PREPROCESSING_MODEL || process.env.WORKER_MODEL || "gpt-4o-mini";

    // Create initial state
    let state = createInitialState({
        userQuery: params.userQuery,
        requestId: params.requestId,
        chatSessionId: params.chatSessionId,
        chatTime: params.chatTime,
        chatHistory: params.chatHistory || [],
        llmProvider,
        llmModelOrchestrator: params.llmModelOrchestrator || process.env.ORCHESTRATOR_MODEL || "gpt-4",
        llmModelWorker: params.llmModelWorker || process.env.WORKER_MODEL || "gpt-4",
        llmModelSynthesizer: params.llmModelSynthesizer || process.env.SYNTHESIZER_MODEL || "gpt-4",
        qdrantUrl: params.qdrantUrl || process.env.QDRANT_URL,
        qdrantApiKey: params.qdrantApiKey || process.env.QDRANT_API_KEY,
        neo4jUri: params.neo4jUri || process.env.NEO4J_URI,
        neo4jUser: params.neo4jUser || process.env.NEO4J_USER,
        neo4jPassword: params.neo4jPassword || process.env.NEO4J_PASSWORD,
    });

    // ---- Classify + expand pre-step (runs BEFORE preprocessor, before
    // any retrieval) ----
    // Known places for the router prompt, from metadata_registry's
    // village_name / location_moo / subdistrict / district / province.
    // Cached per warm container (see getCommunityMetadataCached), so this
    // is normally free; the preprocessor reuses the same cached records.
    let knownPlaces = "";
    let registryLocations: CommunityLocation[] = [];
    try {
        registryLocations = toCommunityLocations(await getCommunityMetadataCached());
        knownPlaces = knownPlacesSummary(registryLocations);
    } catch (e) {
        console.warn(`[Workflow] Could not load community metadata for routing: ${e}`);
    }

    // ---- Lead agent (default): one model plans the answer and spawns
    // workers within limits (see lead-agent.ts). The fixed routing below
    // runs when AGENT_MODE=pipeline, or when the lead agent fails. ----
    if (leadAgentEnabled() && registryLocations.length) {
        try {
            return await runLeadPath(state, params, registryLocations, stopPoint);
        } catch (e) {
            if (e instanceof StopRequestedError) throw e;
            console.error(`[Workflow] Lead agent failed, falling back to the pipeline: ${e}`);
            await params.streamCallback?.({
                type: "node_complete",
                node: "lead",
                message: "Switching to the standard search",
                details: { action: "fallback" },
            });
        }
    }

    await stopPoint();
    const classifyResult = await classifyAndExpandNode(
        params.userQuery,
        params.previousTurns || [],
        llmProvider,
        llmModelPreprocessor,
        knownPlaces
    );
    state = { ...state, isFollowupQuery: classifyResult.isFollowupQuery };

    // ---- Clarification path: query too ambiguous to retrieve usefully —
    // skip the entire pipeline and stream a clarifying question directly.
    if (classifyResult.needsClarification && classifyResult.clarificationQuestion) {
        await params.streamCallback?.({
            type: "node_complete",
            node: "classify",
            message: "Clarification needed before searching",
            details: { outcome: "clarification" },
        });

        state = {
            ...state,
            finalAnswer: classifyResult.clarificationQuestion,
            suggestions: classifyResult.clarificationOptions ?? [],
            synthesisQuality: "clarification",
            retrievalRoute: "clarify",
            currentStep: "complete",
            status: "success",
            completedAt: new Date().toISOString(),
        };

        console.log(`[Workflow] Clarification route — skipping pipeline. Question: "${classifyResult.clarificationQuestion}"`);
        return state;
    }

    // ---- Registry path: a question about the set of communities itself
    // ("how many villages are in the kg?"). Answered from metadata_registry,
    // the authoritative list, instead of asking every village (which gives
    // partial, disagreeing counts). Not in Plan mode, which always runs the
    // full pipeline. ----
    if (classifyResult.route === "registry" && registryLocations.length && !params.forceFullRoute) {
        await params.streamCallback?.({
            type: "node_complete",
            node: "classify",
            message: "Question about the communities themselves — answering from the registry",
            details: { outcome: "registry" },
        });
        await stopPoint();
        await params.streamCallback?.({ type: "node_start", node: "synthesizer", message: "Reading the community registry..." });
        const question =
            classifyResult.isFollowupQuery && classifyResult.expandedQuery
                ? `${params.userQuery}\n(Resolved from the conversation: ${classifyResult.expandedQuery})`
                : params.userQuery;
        const answer = await answerFromRegistry({
            question,
            locations: registryLocations,
            llmProvider,
            llmModel: state.llmModelSynthesizer,
        });
        await params.streamCallback?.({ type: "node_complete", node: "synthesizer", message: "Answered from the registry", details: { quality: "good" } });
        console.log(`[Workflow] Registry route — answered from ${registryLocations.length} registry records`);
        return {
            ...state,
            finalAnswer: answer,
            synthesisQuality: "good",
            retrievalRoute: "registry",
            currentStep: "complete",
            status: "success",
            completedAt: new Date().toISOString(),
        };
    }

    // ---- Skip-retrieval path: follow-up question AND a reusable
    // previous-turn aggregated file actually exists. Bypass preprocessor/
    // orchestrator/workers/aggregator entirely and go straight to the
    // synthesizer with the PREVIOUS turn's content. ----
    if (classifyResult.reusableAggregatedS3Path) {

        await params.streamCallback?.({
            type: "node_progress",
            node: "classify",
            message: "Detected follow-up question — reusing previous turn's retrieved content",
        });

        const previousContent = await fetchAggregatedFile(classifyResult.reusableAggregatedS3Path);

        if (previousContent) {
            // Write the reused content to a fresh local file so
            // synthesizerNode's normal aggregatedFilepath-reading path
            // (fs.readFile — see synthesizer.ts) works completely
            // unchanged; it has no idea this content came from a
            // previous turn rather than this turn's own aggregator run.
            const fs = await import("fs/promises");
            const path = await import("path");
            const os = await import("os");
            const tmpDir = params.requestId ? `/tmp/${params.requestId}` : os.tmpdir();
            await fs.mkdir(tmpDir, { recursive: true });
            const reusedFilepath = path.join(tmpDir, "reused_previous_turn.md");
            await fs.writeFile(reusedFilepath, previousContent, "utf-8");

            state = {
                ...state,
                skippedRetrieval: true,
                retrievalRoute: "reuse",
                aggregatedFilepath: reusedFilepath,
                // This turn produced no NEW aggregated content of its
                // own — aggregatedS3Path stays null, so persistChatTurn
                // in index.ts correctly persists nothing new for this
                // field. A later follow-up to THIS turn will fall back
                // to the full pipeline (see the no-reusable-path branch
                // below), which is correct: there's no new content to
                // chain a second skip onto. aggregatedResultCount stays
                // at its createInitialState default (0) — skippedRetrieval
                // is the correct signal that nothing was freshly
                // aggregated this turn, not a special numeric sentinel
                // that every other reader of this field would need to
                // know to special-case.
                currentStep: "skipped_retrieval",
            };

            await stopPoint();
            state = await synthesizerNode(state, params.streamCallback, params.chatHistoryPromise);

            console.log(`📊 WORKFLOW SUMMARY (skipped retrieval — follow-up)\nStatus: ${state.status}\nReused content from: ${classifyResult.reusableAggregatedS3Path}`);

            return state;
        }

        console.warn(
            "\n⚠️  Follow-up detected but failed to fetch previous turn's content from S3 — " +
            "falling back to full pipeline"
        );

        // Close out the classify decision in the UI as "couldn't reuse →
        // fetch fresh", so the thinking block reads coherently. Without this,
        // the classify step would still show its running "deciding…" line
        // right as fresh retrieval (preprocessor/...) kicks off below.
        // Marked complete to resolve the decision before preprocessor starts;
        // details.outcome lets the frontend pick a fallback-specific message.
        await params.streamCallback?.({
            type: "node_complete",
            node: "classify",
            message: "Follow-up detected but couldn't reuse previous turn's content — fetching fresh",
            details: { outcome: "fallback" },
        });

        // Falls through to the normal path below — never block the
        // request on a fetch failure, just pay the retrieval cost again.
    }

    // ---- Fast path: simple question -> evidence passages -> synthesizer ----
    // The router judged the question answerable from source passages
    // alone. The preprocessor runs in "fast" mode (location-scoped evidence
    // search, chunk ranking, S3 fetch — no Stage A/B, no canonical lookup),
    // and orchestrator/workers/aggregator are skipped entirely. The
    // passages are written in the aggregator's file format, so the
    // synthesizer and next turn's follow-up reuse work unchanged.
    let preprocessorDone = false;
    if (classifyResult.route === "fast" && !params.forceFullRoute) {
        await params.streamCallback?.({
            type: "node_complete",
            node: "classify",
            message: "Simple question — answering from the source documents directly",
            details: { outcome: "fast" },
        });

        await stopPoint();
        state = await preprocessorNode(
            state,
            params.streamCallback,
            classifyResult.expandedQuery || undefined,
            { route: "fast", placeHints: classifyResult.places }
        );

        if (state.preprocessor_chunk_ids.length > 0) {
            const os = await import("os");
            const written = await writeEvidenceOnlyFile(
                state.userQuery,
                state.preprocessor_chunk_ids,
                state.preprocessor_chunk_texts,
                state.preprocessor_chunk_details,
                state.preprocessor_community_labels,
                state.requestId ? `/tmp/${state.requestId}/query_results` : os.tmpdir()
            );

            if (written.filepath) {
                state = {
                    ...state,
                    retrievalRoute: "fast",
                    aggregatedFilepath: written.filepath,
                    aggregatedResultCount: written.passageCount,
                    currentStep: "aggregator_complete",
                };

                // Persist for follow-up reuse, in parallel with synthesis
                // (the upload must not add to this turn's latency).
                const uploadPromise =
                    state.chatSessionId && state.chatTime
                        ? uploadAggregatedFile(written.filepath, state.chatSessionId, state.chatTime).catch((e) => {
                              console.warn(`[Workflow] Fast-path S3 upload failed: ${e}`);
                              return null;
                          })
                        : Promise.resolve(null);

                await stopPoint();
                state = await synthesizerNode(state, params.streamCallback, params.chatHistoryPromise);
                const s3Key = await uploadPromise;
                if (s3Key) state = { ...state, aggregatedS3Path: s3Key };

                console.log(
                    `📊 WORKFLOW SUMMARY (fast path)\nStatus: ${state.status}\n` +
                    `Execution time: ${state.executionTimeSeconds?.toFixed(2) || 0}s\n` +
                    `Passages: ${written.passageCount}\nCommunity resolution: ${state.preprocessor_community_resolution}`
                );
                return state;
            }
        }

        // Nothing usable from the fast route. If evidence search itself
        // found nothing, the full preprocessor would find nothing either —
        // keep this state and go straight to the orchestrator (its own
        // fallback search). Otherwise re-run the preprocessor in full mode.
        console.log("[Workflow] Fast path produced no passages — falling back to full pipeline");
        preprocessorDone = state.preprocessor_evidence_ids.length === 0;
    }

    // ---- Normal full-pipeline path ----
    // Execute preprocessor — passes the pre-expanded query from the
    // classify step (if the classify call succeeded and chat history
    // existed) so preprocessor.ts skips its own redundant expansion call.
    state = { ...state, retrievalRoute: "full" };
    if (!preprocessorDone) {
        await stopPoint();
        state = await preprocessorNode(
            state,
            params.streamCallback,
            classifyResult.expandedQuery || state.expandedQuery || undefined,
            { route: "full", placeHints: classifyResult.places }
        );
    }

    // Execute orchestrator
    await stopPoint();
    state = await orchestratorNode(state, params.streamCallback);

    // Check if we should continue
    let nextNode = shouldContinueAfterOrchestrator(state);

    if (nextNode === "END") {
        return state;
    }

    // No-strategies case: shouldContinueAfterOrchestrator returns
    // "synthesizer" directly, skipping workers entirely. Route through
    // "aggregator" instead — aggregatorNode handles an empty
    // markdownFiles list correctly (produces a clean null/0 no-results
    // state, see that function), and this keeps the aggregator stage's
    // logging/streaming consistent regardless of which path got here,
    // rather than silently skipping a pipeline stage.
    if (nextNode === "synthesizer") {
        nextNode = "aggregator";
    }

    // Execute workers if needed
    if (nextNode === "workers") {
        await stopPoint();
        state = await workersNode(state, params.streamCallback);
        nextNode = shouldContinueAfterWorkers(state);

        if (nextNode === "END") {
            return state;
        }
    }

    // Execute aggregator — NEW step, between workers and synthesizer.
    // Always runs once workers have (even partially) succeeded, including
    // the orchestrator's "skip workers, go straight to synthesizer"
    // no-strategies case, where aggregatorNode will simply find zero
    // markdown files and produce a clean no-results state for the
    // synthesizer to report correctly.
    if (nextNode === "aggregator") {
        await stopPoint();
        state = await aggregatorNode(state, params.streamCallback);
        nextNode = shouldContinueAfterAggregator(state);

        if (nextNode === "END") {
            return state;
        }
    }

    // Execute synthesizer
    if (nextNode === "synthesizer") {
        await stopPoint();
        state = await synthesizerNode(state, params.streamCallback, params.chatHistoryPromise);
    }

    // Print summary
    console.log(`📊 WORKFLOW SUMMARY\n${"=".repeat(60)}\nStatus: ${state.status}\nExecution time: ${state.executionTimeSeconds?.toFixed(2) || 0}s\nStrategies executed: ${state.strategies.length}\nTotal results: ${state.totalResultsCount}\nMarkdown files created: ${state.markdownFiles.length}\nAggregated file: ${state.aggregatedFilepath || "(none)"}`);

    if (state.error) {
        console.log(`\n❌ Error: ${state.error}`);
    } else {
        console.log(`\n✅ Answer generated (quality: ${state.synthesisQuality})`);
    }

    return state;
}
// ---------------------------------------------------------------------------
// Lead agent path
// ---------------------------------------------------------------------------

type WorkflowParams = Parameters<typeof runMultiAgentWorkflow>[0];

/**
 * Run the lead agent for this question and turn its result into the
 * workflow state the rest of the system expects: finalAnswer, a findings
 * file in the aggregator's format (evidence view, follow-up reuse, the
 * planner) and its S3 copy. Throws when the lead agent cannot answer, so
 * the caller falls back to the pipeline.
 */
async function runLeadPath(
    initial: MultiAgentState,
    params: WorkflowParams,
    locations: CommunityLocation[],
    stopPoint: () => Promise<void>
): Promise<MultiAgentState> {
    const started = Date.now();
    let state = initial;
    const provider = state.llmProvider;
    const leadModel = process.env.LEAD_MODEL || state.llmModelSynthesizer;
    const workerModel = process.env.LEAD_WORKER_MODEL || state.llmModelSynthesizer;
    const previousPath = params.previousTurns?.[0]?.aggregatedS3Path;
    const hasGraph = leadLimits().graph > 0;

    const leadLLM = (await getReasoningLLM(provider, leadModel, 0.1)) as any;
    const workerLLM = await getReasoningLLM(provider, workerModel, 0.1);
    const bound = leadLLM.bindTools(leadTools({ hasGraph, hasPrevious: !!previousPath }));

    // The graph analysis is the existing pipeline up to the aggregator.
    const graph = async (question: string) => {
        // Start clean, so a second analysis does not repeat the first one's results.
        state = { ...state, strategies: [], markdownFiles: [], aggregatedFilepath: null };
        state = await preprocessorNode(state, params.streamCallback, question, { route: "full" });
        await stopPoint();
        state = await orchestratorNode(state, params.streamCallback);
        if (shouldContinueAfterOrchestrator(state) === "workers") {
            await stopPoint();
            state = await workersNode(state, params.streamCallback);
        }
        await stopPoint();
        state = await aggregatorNode(state, params.streamCallback);
        if (!state.aggregatedFilepath) return null;
        const fs = await import("fs/promises");
        return { content: await fs.readFile(state.aggregatedFilepath, "utf-8"), filepath: state.aggregatedFilepath };
    };

    const history = params.chatHistoryPromise
        ? formatChatHistory(trimChatHistory(await params.chatHistoryPromise.catch(() => [] as ChatTurn[])))
        : "";

    const result = await runLeadAgent({
        question: params.userQuery,
        locations,
        history,
        mustGather: !!params.forceFullRoute,
        emit: async (e) => {
            await params.streamCallback?.(e);
        },
        stopPoint,
        deps: {
            lead: bound,
            worker: workerLLM,
            search: searchPassagesLive,
            graphFacts: createGraphFactsLookup(),
            ...(hasGraph ? { graph } : {}),
            ...(previousPath ? { loadPrevious: () => fetchAggregatedFile(previousPath) } : {}),
        },
    });

    if (result.clarification) {
        return {
            ...state,
            finalAnswer: result.answer,
            suggestions: result.suggestions,
            synthesisQuality: "clarification",
            retrievalRoute: "clarify",
            currentStep: "complete",
            status: "success",
            completedAt: new Date().toISOString(),
        };
    }

    // Findings file: what the lead gathered, plus the graph file when one ran.
    let aggregatedFilepath: string | null = state.aggregatedFilepath || null;
    let aggregatedS3Path: string | null = state.aggregatedS3Path || null;
    if (result.findings) {
        const fs = await import("fs/promises");
        const path = await import("path");
        const os = await import("os");
        const dir = state.requestId ? `/tmp/${state.requestId}` : os.tmpdir();
        await fs.mkdir(dir, { recursive: true });
        aggregatedFilepath = path.join(dir, "lead_findings.md");
        await fs.writeFile(aggregatedFilepath, result.findings, "utf-8");
        if (state.chatSessionId && state.chatTime) {
            aggregatedS3Path =
                (await uploadAggregatedFile(aggregatedFilepath, state.chatSessionId, state.chatTime).catch((e) => {
                    console.warn(`[Workflow] Lead findings upload failed: ${e}`);
                    return null;
                })) || aggregatedS3Path;
        }
    }

    console.log(
        `📊 WORKFLOW SUMMARY (lead agent)\nSteps: ${result.usage.steps}, searches: ${result.usage.searches}, ` +
        `worker rounds: ${result.usage.workerRounds} (${result.usage.workers} villages), ` +
        `graph: ${result.usage.graphFacts} relationships from ${result.usage.graphLookups} lookups, ` +
        `${result.usage.graph} full analyses (${result.usage.graphWithFindings} with findings)\n` +
        `Time: ${((Date.now() - started) / 1000).toFixed(1)}s`
    );

    return {
        ...state,
        finalAnswer: result.answer,
        suggestions: result.suggestions,
        synthesisQuality: result.findings ? "good" : "basic",
        retrievalRoute: "lead",
        aggregatedFilepath,
        aggregatedS3Path,
        preprocessor_community_labels: { ...result.labels, ...state.preprocessor_community_labels },
        currentStep: "complete",
        status: "success",
        executionTimeSeconds: (Date.now() - started) / 1000,
        completedAt: new Date().toISOString(),
    };
}
