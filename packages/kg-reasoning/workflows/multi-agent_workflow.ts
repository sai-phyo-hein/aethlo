/**
 * Multi-agent workflow for knowledge graph reasoning.
 * 
 * Orchestrates the flow: Orchestrator → Workers (parallel) → Synthesizer
 * 
 * This module implements the complete multi-agent workflow including
 * orchestrator, worker, and synthesizer nodes.
 */

import { OrchestratorAgent } from "../agents/orchestrator";
import {
    MultiAgentState,
    createInitialState,
    updateStateFromOrchestrator,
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
    tool_name: string;
    error_type: ToolErrorType;
    error_message: string;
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
            tool_name: toolName,
            error_type: ToolErrorType.TOOL_EXECUTION_ERROR,
            error_message: String(result.error),
            timestamp: new Date().toISOString(),
            step: "unknown",
        };
    }

    // Check for error arrays
    if (Array.isArray(result) && result.length === 1 && result[0]?.error) {
        return {
            tool_name: toolName,
            error_type: ToolErrorType.TOOL_EXECUTION_ERROR,
            error_message: String(result[0].error),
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
                    tool_name: msg.name || "unknown",
                    error_type: ToolErrorType.TOOL_EXECUTION_ERROR,
                    error_message: content,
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
        const updatedState = { ...state, current_step: "orchestrator_running" };

        // Initialize orchestrator agent with error handling
        let orchestrator: OrchestratorAgent;
        try {
            orchestrator = new OrchestratorAgent(
                updatedState.llm_provider,
                updatedState.llm_model_orchestrator,
            );
            await orchestrator.initialize();
        } catch (initError) {
            console.error(`\n❌ Failed to initialize orchestrator agent:`);
            console.error(`   Provider: ${updatedState.llm_provider}`);
            console.error(`   Model: ${updatedState.llm_model_orchestrator}`);
            console.error(`   Error: ${initError instanceof Error ? initError.message : String(initError)}`);
            
            throw new Error(`Orchestrator initialization failed: ${initError instanceof Error ? initError.message : String(initError)}`);
        }

        // Analyze user query and plan strategies
        console.log(`\nAnalyzing query: "${updatedState.user_query}"`);
        
        await streamCallback?.({
            type: "node_progress",
            node: "orchestrator",
            message: "Analyzing query and planning strategies...",
        });
        
        let result: any;
        try {
            result = await orchestrator.analyzeAndPlan(updatedState.user_query);
        } catch (planError) {
            console.error(`\n❌ Failed to analyze and plan:`);
            console.error(`   Error: ${planError instanceof Error ? planError.message : String(planError)}`);
            
            // Check if this is a tool call error
            if (planError instanceof Error && planError.message.includes("tool")) {
                toolErrors.push({
                    tool_name: "orchestrator_tools",
                    error_type: ToolErrorType.TOOL_EXECUTION_ERROR,
                    error_message: planError.message,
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
                    console.warn(`   - ${err.tool_name}: ${err.error_message}`);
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
                ? `${finalState.error}; Tool errors: ${toolErrors.map(e => e.tool_name).join(", ")}`
                : `Tool call warnings in orchestrator: ${toolErrors.map(e => e.tool_name).join(", ")}`;
        }

        // Log orchestrator completion summary
        console.log(`\n✅ Orchestrator complete:`);
        console.log(`   - Entities found: ${finalState.entities_found.length}`);
        console.log(`   - Predicates found: ${finalState.predicates_found.length}`);
        console.log(`   - Communities identified: ${finalState.communities_identified.length}`);
        console.log(`   - Resolution method: ${finalState.resolution_method || "unknown"}`);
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
                entities_found: finalState.entities_found.length,
                predicates_found: finalState.predicates_found.length,
                communities_identified: finalState.communities_identified.length,
                strategies: finalState.strategies.map(s => s.name),
            },
        });

        return finalState;

    } catch (error) {
        console.error(`\n❌ Orchestrator error: ${error}`);
        
        // Provide detailed error context
        let errorMessage = `Orchestrator failed: ${error instanceof Error ? error.message : String(error)}`;
        if (toolErrors.length > 0) {
            errorMessage += `\nTool errors: ${toolErrors.map(e => `${e.tool_name}: ${e.error_message}`).join("; ")}`;
        }
        
        return {
            ...state,
            status: "error",
            error: errorMessage,
            current_step: "orchestrator_error",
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
        let updatedState = { ...state, current_step: "workers_running" };
        const strategies = state.strategies || [];

        if (strategies.length === 0) {
            console.log("⚠️  No strategies to execute");
            return updatedState;
        }

        console.log(`\nExecuting ${strategies.length} strategies in parallel...`);

        // TODO: Implement actual worker logic
        // For now, create placeholder results with error simulation
        const workerPromises = strategies.map(async (strategy, index) => {
            try {
                console.log(`   [Worker ${index + 1}] Starting: ${strategy.name}`);
                
                // Stream worker start
                await streamCallback?.({
                    type: "node_progress",
                    node: "workers",
                    message: `Worker ${index + 1}/${strategies.length}: ${strategy.name}`,
                    details: { strategy: strategy.name, worker_index: index + 1 },
                });
                
                // Validate strategy has required data
                if (!strategy.canonical_ids || 
                    (!strategy.canonical_ids.entities?.length && !strategy.canonical_ids.predicates?.length)) {
                    console.warn(`   [Worker ${index + 1}] ⚠️  Strategy has no canonical IDs`);
                    
                    workerErrors.push({
                        tool_name: `worker_${strategy.name}`,
                        error_type: ToolErrorType.VALIDATION_ERROR,
                        error_message: "Strategy has no entities or predicates to query",
                        timestamp: new Date().toISOString(),
                        step: "workers",
                    });
                }

                // Placeholder: simulate worker execution
                // In actual implementation, this would:
                // 1. Initialize worker agent
                // 2. Execute Neo4j queries based on strategy
                // 3. Handle tool call errors from Neo4j
                // 4. Write results to markdown file
                
                return {
                    strategy_name: strategy.name,
                    status: "success",
                    markdown_file: `/tmp/strategy_${index + 1}_${strategy.name}.md`,
                    results_count: 0,
                };
                
            } catch (workerError) {
                console.error(`   [Worker ${index + 1}] ❌ Failed: ${workerError}`);
                
                workerErrors.push({
                    tool_name: `worker_${strategy.name}`,
                    error_type: ToolErrorType.TOOL_EXECUTION_ERROR,
                    error_message: workerError instanceof Error ? workerError.message : String(workerError),
                    timestamp: new Date().toISOString(),
                    step: "workers",
                });
                
                // Return partial failure result
                return {
                    strategy_name: strategy.name,
                    status: "failed",
                    error: workerError instanceof Error ? workerError.message : String(workerError),
                    markdown_file: null,
                    results_count: 0,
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
        console.log(`   - Total results: ${updatedState.total_results_count}`);
        console.log(`   - Markdown files: ${updatedState.markdown_files.length}`);

        // Stream completion
        await streamCallback?.({
            type: "node_complete",
            node: "workers",
            message: `Workers complete: ${successCount}/${strategies.length} successful`,
            details: {
                successful: successCount,
                failed: failedCount,
                total_results: updatedState.total_results_count,
            },
        });

        // Log detailed error information
        if (workerErrors.length > 0) {
            console.warn(`\n⚠️  Worker tool errors:`);
            workerErrors.forEach(err => {
                console.warn(`   - ${err.tool_name} (${err.error_type}): ${err.error_message}`);
            });
        }

        // If all workers failed, mark as error
        if (successCount === 0 && strategies.length > 0) {
            console.error(`\n❌ All workers failed - cannot proceed`);
            
            return {
                ...updatedState,
                status: "error",
                error: `All ${strategies.length} workers failed. Tool errors: ${workerErrors.map(e => e.tool_name).join(", ")}`,
                current_step: "workers_all_failed",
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
            errorMessage += `\nTool errors: ${workerErrors.map(e => `${e.tool_name}: ${e.error_message}`).join("; ")}`;
        }
        
        return {
            ...state,
            status: "error",
            error: errorMessage,
            current_step: "workers_error",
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
 * NOTE: This is a placeholder implementation. The actual synthesizer agent logic
 * needs to be implemented in agents/synthesizer.ts based on the Python version.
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
        const updatedState = { ...state, current_step: "synthesizer_running" };

        // Validate we have data to synthesize
        if (state.markdown_files.length === 0 && state.total_results_count === 0) {
            console.warn(`\n⚠️  No results to synthesize:`);
            console.warn(`   - Markdown files: 0`);
            console.warn(`   - Total results: 0`);
            console.warn(`   - This might indicate upstream worker failures`);
            
            // Check if we had strategies but no results
            if (state.strategies.length > 0) {
                synthesizerErrors.push({
                    tool_name: "synthesizer_input_validation",
                    error_type: ToolErrorType.EMPTY_RESULT,
                    error_message: `No worker results available despite ${state.strategies.length} strategies`,
                    timestamp: new Date().toISOString(),
                    step: "synthesizer",
                });
            }
        }

        // TODO: Implement actual synthesizer logic
        // For now, create a placeholder answer with error awareness
        let answer = `Based on the analysis of ${state.strategies.length} strategies, here is a synthesized answer to: "${state.user_query}"\n\n`;
        
        if (state.entities_found.length > 0 || state.predicates_found.length > 0) {
            answer += `The orchestrator identified ${state.entities_found.length} entities and ${state.predicates_found.length} predicates. `;
        }
        
        if (state.communities_identified.length > 0) {
            answer += `${state.communities_identified.length} communities were identified for analysis.\n\n`;
        }
        
        // Include warning about errors if present
        if (state.error) {
            answer += `\n⚠️ Note: Some errors occurred during analysis:\n${state.error}\n\n`;
        }
        
        if (state.failed_strategies.length > 0) {
            answer += `\n⚠️ Failed strategies: ${state.failed_strategies.join(", ")}\n\n`;
        }
        
        answer += `[Full implementation pending - see agents/synthesizer.ts]`;

        const result = {
            answer,
            synthesis_quality: state.markdown_files.length === 0 ? "poor" : "basic",
            files_read: state.markdown_files.length,
            results_analyzed: state.total_results_count,
        };

        // Update state with synthesizer results
        const finalState = updateStateFromSynthesizer(updatedState, result);

        console.log(`\n✅ Synthesizer complete:`);
        console.log(`   - Files read: ${finalState.files_read}`);
        console.log(`   - Results analyzed: ${finalState.results_analyzed}`);
        console.log(`   - Answer quality: ${finalState.synthesis_quality}`);
        console.log(`   - Tool errors encountered: ${synthesizerErrors.length}`);

        // Log warnings if synthesis quality is poor
        if (result.synthesis_quality === "poor") {
            console.warn(`\n⚠️  Synthesis quality is poor due to insufficient data`);
        }

        // Stream completion
        await streamCallback?.({
            type: "node_complete",
            node: "synthesizer",
            message: "Synthesis complete",
            details: {
                quality: finalState.synthesis_quality,
                files_read: finalState.files_read,
                results_analyzed: finalState.results_analyzed,
            },
        });

        return finalState;

    } catch (error) {
        console.error(`\n❌ Synthesizer error: ${error}`);
        
        let errorMessage = `Synthesizer failed: ${error instanceof Error ? error.message : String(error)}`;
        if (synthesizerErrors.length > 0) {
            errorMessage += `\nTool errors: ${synthesizerErrors.map(e => `${e.tool_name}: ${e.error_message}`).join("; ")}`;
        }
        
        return {
            ...state,
            status: "error",
            error: errorMessage,
            current_step: "synthesizer_error",
        };
    }
}

/**
 * Run the complete multi-agent reasoning workflow.
 * 
 * Executes the workflow: Orchestrator → Workers (parallel) → Synthesizer
 * 
 * @param user_query - The user's question
 * @param llm_provider - LLM provider to use (default: "openai")
 * @param llm_model_orchestrator - Model for orchestrator (default: "gpt-4")
 * @param llm_model_worker - Model for workers (default: "gpt-4")
 * @param llm_model_synthesizer - Model for synthesizer (default: "gpt-4")
 * @param qdrant_url - Qdrant server URL
 * @param qdrant_api_key - Qdrant API key
 * @param neo4j_uri - Neo4j server URI
 * @param neo4j_user - Neo4j username
 * @param neo4j_password - Neo4j password
 * @param streamCallback - Optional callback for streaming progress updates
 * @returns Final state with answer and metadata
 */
export async function runMultiAgentWorkflow(params: {
    user_query: string;
    llm_provider?: string;
    llm_model_orchestrator?: string;
    llm_model_worker?: string;
    llm_model_synthesizer?: string;
    qdrant_url?: string;
    qdrant_api_key?: string;
    neo4j_uri?: string;
    neo4j_user?: string;
    neo4j_password?: string;
    streamCallback?: StreamCallback;
}): Promise<MultiAgentState> {
    console.log("\n" + "=".repeat(60));
    console.log("🚀 MULTI-AGENT KG REASONING WORKFLOW");
    console.log("=".repeat(60));
    console.log(`\nUser Query: ${params.user_query}\n`);

    // Create initial state
    let state = createInitialState({
        user_query: params.user_query,
        llm_provider: params.llm_provider || process.env.REASONING_PROVIDER || "openai",
        llm_model_orchestrator: params.llm_model_orchestrator || process.env.ORCHESTRATOR_MODEL || "gpt-4",
        llm_model_worker: params.llm_model_worker || process.env.WORKER_MODEL || "gpt-4",
        llm_model_synthesizer: params.llm_model_synthesizer || process.env.SYNTHESIZER_MODEL || "gpt-4",
        qdrant_url: params.qdrant_url || process.env.QDRANT_URL,
        qdrant_api_key: params.qdrant_api_key || process.env.QDRANT_API_KEY,
        neo4j_uri: params.neo4j_uri || process.env.NEO4J_URI,
        neo4j_user: params.neo4j_user || process.env.NEO4J_USER,
        neo4j_password: params.neo4j_password || process.env.NEO4J_PASSWORD,
    });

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
    console.log(`Execution time: ${state.execution_time_seconds?.toFixed(2) || 0}s`);
    console.log(`Strategies executed: ${state.strategies.length}`);
    console.log(`Total results: ${state.total_results_count}`);
    console.log(`Markdown files created: ${state.markdown_files.length}`);

    if (state.error) {
        console.log(`\n❌ Error: ${state.error}`);
    } else {
        console.log(`\n✅ Answer generated (quality: ${state.synthesis_quality})`);
    }

    console.log("=".repeat(60) + "\n");

    return state;
}
