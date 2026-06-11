/**
 * Multi-agent workflow for knowledge graph reasoning.
 * 
 * Orchestrates the flow: Orchestrator → Workers (parallel) → Synthesizer
 * 
 * This module implements the complete multi-agent workflow including
 * orchestrator, worker, and synthesizer nodes.
 */

import { OrchestratorAgent } from "../agents/orchestrator";
import { SynthesizerAgent } from "../agents/synthesizer";
import { WorkerAgent } from "../agents/worker";
import { PreProcessor } from "../agents/preprocessor";
import { setMarkdownManager } from "../agents/tools/markdown-tools";
import {
    MultiAgentState,
    createInitialState,
    updateStateFromOrchestrator,
    updateStateFromPreprocessor,
    updateStateFromWorker,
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
 * PreProcessor node: Runs 9-step pipeline before orchestrator.
 *
 * Expands query, searches evidence, filters with LLM, resolves canonical IDs.
 * Non-fatal: on failure, orchestrator falls back to original ReAct behavior.
 *
 * @param state - Current workflow state
 * @param streamCallback - Optional callback for streaming progress updates
 * @returns Updated state with pre-processor results
 */
export async function preprocessorNode(
    state: MultiAgentState,
    streamCallback?: StreamCallback
): Promise<MultiAgentState> {
    console.log("\n" + "=".repeat(60));
    console.log("🔍 PRE-PROCESSOR AGENT");
    console.log("=".repeat(60));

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

        const result = await preprocessor.run(updatedState.userQuery);
        updatedState = updateStateFromPreprocessor(updatedState, result);

        console.log(`\n  ✅ Pre-processor complete:`);
        console.log(`     - Query type: ${updatedState.preprocessor_query_type}`);
        console.log(`     - Entity IDs: ${updatedState.preprocessor_entity_ids.length}`);
        console.log(`     - Predicate IDs: ${updatedState.preprocessor_predicate_ids.length}`);
        console.log(`     - Community IDs: ${updatedState.preprocessor_community_ids.length}`);
        console.log(`     - Needs pathing: ${updatedState.preprocessor_needs_pathing}`);
        console.log(`     - Needs community: ${updatedState.preprocessor_needs_community}`);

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
    console.log("\n" + "=".repeat(60));
    console.log("🎯 ORCHESTRATOR AGENT");
    console.log("=".repeat(60));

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
                console.log("[Orchestrator] Using context-aware mode (pre-processor IDs available)");
                result = await orchestrator.analyzeAndPlanWithContext(updatedState);
            } else {
                console.log("[Orchestrator] Using ReAct mode (no pre-processor IDs)");
                result = await orchestrator.analyzeAndPlan(updatedState.userQuery);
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
        console.log(`\n✅ Orchestrator complete:`);
        console.log(`   - Entities found: ${finalState.entitiesFound.length}`);
        console.log(`   - Predicates found: ${finalState.predicatesFound.length}`);
        console.log(`   - Communities identified: ${finalState.communitiesIdentified.length}`);
        console.log(`   - Resolution method: ${finalState.resolutionMethod || "unknown"}`);
        console.log(`   - Strategies planned: ${finalState.strategies.length}`);
        console.log(`   - Tool errors encountered: ${toolErrors.length}`);

        // Log each strategy
        if (finalState.strategies.length > 0) {
            finalState.strategies.forEach((strategy, index) => {
                console.log(`   ${index + 1}. ${strategy.name}`);
            });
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

    console.log(`\n➡️  Proceeding to workers with ${state.strategies.length} strategies`);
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
    console.log("\n" + "=".repeat(60));
    console.log("⚙️  WORKER AGENTS (Parallel Execution)");
    console.log("=".repeat(60));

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

        console.log(`\nExecuting ${strategies.length} strategies in parallel...`);

        const workerPromises = strategies.map(async (strategy, index) => {
            try {
                console.log(`   [Worker ${index + 1}] Starting: ${strategy.name}`);
                
                // Stream worker start
                await streamCallback?.({
                    type: "node_progress",
                    node: "workers",
                    message: `Worker ${index + 1}/${strategies.length}: ${strategy.name}`,
                    details: { strategy: strategy.name, workerIndex: index + 1 },
                });
                
                // Validate strategy has required data
                if (!strategy.canonicalIds || 
                    (!strategy.canonicalIds.entities?.length && !strategy.canonicalIds.predicates?.length)) {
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
                
                console.log(`   [Worker ${index + 1}] ✅ Complete: ${result.status}`);
                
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
        
        console.log(`\n✅ Workers complete:`);
        console.log(`   - Successful: ${successCount}/${strategies.length}`);
        console.log(`   - Failed: ${failedCount}`);
        console.log(`   - Tool errors: ${workerErrors.length}`);
        console.log(`   - Total results: ${updatedState.totalResultsCount}`);
        console.log(`   - Markdown files: ${updatedState.markdownFiles.length}`);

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

    console.log("\n➡️  Proceeding to synthesizer");
    return "synthesizer";
}

/**
 * Synthesizer node: Generate final answer.
 * 
 * Uses the SynthesizerAgent to read query results from markdown files
 * and generate a comprehensive natural language answer.
 * 
 * @param state - Current workflow state
 * @param streamCallback - Optional callback for streaming progress updates
 * @returns Updated state with final answer
 */
export async function synthesizerNode(
    state: MultiAgentState,
    streamCallback?: StreamCallback
): Promise<MultiAgentState> {
    console.log("\n" + "=".repeat(60));
    console.log("📝 SYNTHESIZER AGENT");
    console.log("=".repeat(60));

    const synthesizerErrors: ToolCallError[] = [];

    // Stream start event
    await streamCallback?.({
        type: "node_start",
        node: "synthesizer",
        message: "Synthesizing final answer...",
    });

    try {
        const updatedState = { ...state, currentStep: "synthesizer_running" };

        // Set up markdown manager with requestId-based path
        if (state.requestId) {
            console.log(`\n📁 Configuring markdown manager for request: ${state.requestId}`);
            setMarkdownManager(state.requestId);
        }

        // Validate we have data to synthesize
        if (state.markdownFiles.length === 0 && state.totalResultsCount === 0) {
            console.warn(`\n⚠️  No results to synthesize:`);
            console.warn(`   - Markdown files: 0`);
            console.warn(`   - Total results: 0`);
            console.warn(`   - This might indicate upstream worker failures`);
            
            // Check if we had strategies but no results
            if (state.strategies.length > 0) {
                synthesizerErrors.push({
                    toolName: "synthesizer_input_validation",
                    errorType: ToolErrorType.EMPTY_RESULT,
                    errorMessage: `No worker results available despite ${state.strategies.length} strategies`,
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

        // Run synthesizer
        console.log(`\n🔄 Running synthesizer agent with model: ${state.llmModelSynthesizer}`);
        const result = await synthesizerAgent.synthesizeAnswer(
            state.userQuery,
            state.strategies
        );

        // Update state with synthesizer results
        const finalState = updateStateFromSynthesizer(updatedState, result);

        console.log(`\n✅ Synthesizer complete:`);
        console.log(`   - Files read: ${finalState.filesRead}`);
        
        // Log details of files read
        if (result.filesRead && Array.isArray(result.filesRead)) {
            console.log(`\n📄 Files read by synthesizer:`);
            result.filesRead.forEach((file: any, index: number) => {
                console.log(`   ${index + 1}. ${typeof file === 'string' ? file : file.path || file.name || 'unknown'}`);
                // Log content preview if available
                if (typeof file === 'object' && file.content) {
                    const preview = file.content.substring(0, 200).replace(/\n/g, ' ');
                    console.log(`      Preview: ${preview}${file.content.length > 200 ? '...' : ''}`);
                }
            });
        }
        
        console.log(`   - Results analyzed: ${finalState.resultsAnalyzed}`);
        console.log(`   - Answer quality: ${finalState.synthesisQuality}`);
        console.log(`   - Tool errors encountered: ${synthesizerErrors.length}`);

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
}): Promise<MultiAgentState> {
    console.log("\n" + "=".repeat(60));
    console.log("🚀 MULTI-AGENT KG REASONING WORKFLOW");
    console.log("=".repeat(60));
    console.log(`\nUser Query: ${params.userQuery}\n`);
    if (params.requestId) {
        console.log(`Request ID: ${params.requestId}\n`);
    }

    // Create initial state
    let state = createInitialState({
        userQuery: params.userQuery,
        requestId: params.requestId,
        llmProvider: params.llmProvider || process.env.REASONING_PROVIDER || "openai",
        llmModelOrchestrator: params.llmModelOrchestrator || process.env.ORCHESTRATOR_MODEL || "gpt-4",
        llmModelWorker: params.llmModelWorker || process.env.WORKER_MODEL || "gpt-4",
        llmModelSynthesizer: params.llmModelSynthesizer || process.env.SYNTHESIZER_MODEL || "gpt-4",
        qdrantUrl: params.qdrantUrl || process.env.QDRANT_URL,
        qdrantApiKey: params.qdrantApiKey || process.env.QDRANT_API_KEY,
        neo4jUri: params.neo4jUri || process.env.NEO4J_URI,
        neo4jUser: params.neo4jUser || process.env.NEO4J_USER,
        neo4jPassword: params.neo4jPassword || process.env.NEO4J_PASSWORD,
    });

    // Execute preprocessor
    state = await preprocessorNode(state, params.streamCallback);

    // Execute orchestrator
    state = await orchestratorNode(state, params.streamCallback);

    // Check if we should continue
    let nextNode = shouldContinueAfterOrchestrator(state);

    if (nextNode === "END") {
        return state;
    }

    // Execute workers if needed
    if (nextNode === "workers") {
        state = await workersNode(state, params.streamCallback);
        nextNode = shouldContinueAfterWorkers(state);

        if (nextNode === "END") {
            return state;
        }
    }

    // Execute synthesizer
    if (nextNode === "synthesizer") {
        state = await synthesizerNode(state, params.streamCallback);
    }

    // Print summary
    console.log("\n" + "=".repeat(60));
    console.log("📊 WORKFLOW SUMMARY");
    console.log("=".repeat(60));
    console.log(`Status: ${state.status}`);
    console.log(`Execution time: ${state.executionTimeSeconds?.toFixed(2) || 0}s`);
    console.log(`Strategies executed: ${state.strategies.length}`);
    console.log(`Total results: ${state.totalResultsCount}`);
    console.log(`Markdown files created: ${state.markdownFiles.length}`);

    if (state.error) {
        console.log(`\n❌ Error: ${state.error}`);
    } else {
        console.log(`\n✅ Answer generated (quality: ${state.synthesisQuality})`);
    }

    console.log("=".repeat(60) + "\n");

    return state;
}
