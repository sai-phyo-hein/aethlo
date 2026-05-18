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
 * Orchestrator node: Analyzes query and plans strategies.
 * 
 * This is the first node in the multi-agent workflow. It:
 * 1. Initializes the orchestrator agent with the configured LLM
 * 2. Analyzes the user query to identify entities, predicates, and communities
 * 3. Plans up to 5 diverse query strategies for worker agents to execute
 * 4. Updates the workflow state with the planned strategies
 * 
 * @param state - Current workflow state
 * @returns Updated state with strategies and metadata
 */
export async function orchestratorNode(state: MultiAgentState): Promise<MultiAgentState> {
    console.log("\n" + "=".repeat(60));
    console.log("🎯 ORCHESTRATOR AGENT");
    console.log("=".repeat(60));

    try {
        // Update current step
        const updatedState = { ...state, current_step: "orchestrator_running" };

        // Initialize orchestrator agent
        const orchestrator = new OrchestratorAgent(
            updatedState.llm_provider,
            updatedState.llm_model_orchestrator,
        );

        // Analyze user query and plan strategies
        console.log(`\nAnalyzing query: "${updatedState.user_query}"`);
        const result = await orchestrator.analyzeAndPlan(updatedState.user_query);

        // Update state with orchestrator results
        const finalState = updateStateFromOrchestrator(updatedState, result);

        // Log orchestrator completion summary
        console.log(`\n✅ Orchestrator complete:`);
        console.log(`   - Entities found: ${finalState.entities_found.length}`);
        console.log(`   - Predicates found: ${finalState.predicates_found.length}`);
        console.log(`   - Communities identified: ${finalState.communities_identified.length}`);
        console.log(`   - Resolution method: ${finalState.resolution_method || "unknown"}`);
        console.log(`   - Strategies planned: ${finalState.strategies.length}`);

        // Log each strategy
        finalState.strategies.forEach((strategy, index) => {
            console.log(`   ${index + 1}. ${strategy.name}`);
        });

        return finalState;

    } catch (error) {
        console.error(`\n❌ Orchestrator error: ${error}`);
        
        return {
            ...state,
            status: "error",
            error: `Orchestrator failed: ${error instanceof Error ? error.message : String(error)}`,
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
 * @returns Updated state with query results
 */
export async function workersNode(state: MultiAgentState): Promise<MultiAgentState> {
    console.log("\n" + "=".repeat(60));
    console.log("⚙️  WORKER AGENTS (Parallel Execution)");
    console.log("=".repeat(60));

    try {
        let updatedState = { ...state, current_step: "workers_running" };
        const strategies = state.strategies || [];

        if (strategies.length === 0) {
            console.log("⚠️  No strategies to execute");
            return updatedState;
        }

        console.log(`\nExecuting ${strategies.length} strategies in parallel...`);

        // TODO: Implement actual worker logic
        // For now, create placeholder results
        const results = strategies.map((strategy, index) => ({
            strategy_name: strategy.name,
            status: "success",
            markdown_file: `/tmp/strategy_${index + 1}_${strategy.name}.md`,
            results_count: 0,
        }));

        // Update state with all results
        for (const result of results) {
            updatedState = updateStateFromWorker(updatedState, result);
        }

        console.log(`\n✅ Workers complete:`);
        console.log(`   - Successful: ${results.filter(r => r.status === "success").length}`);
        console.log(`   - Failed: ${updatedState.failed_strategies.length}`);
        console.log(`   - Total results: ${updatedState.total_results_count}`);
        console.log(`   - Markdown files: ${updatedState.markdown_files.length}`);

        return updatedState;

    } catch (error) {
        console.error(`\n❌ Workers error: ${error}`);
        
        return {
            ...state,
            status: "error",
            error: `Workers failed: ${error instanceof Error ? error.message : String(error)}`,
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
 * @returns Updated state with final answer
 */
export async function synthesizerNode(state: MultiAgentState): Promise<MultiAgentState> {
    console.log("\n" + "=".repeat(60));
    console.log("📝 SYNTHESIZER AGENT");
    console.log("=".repeat(60));

    try {
        const updatedState = { ...state, current_step: "synthesizer_running" };

        // TODO: Implement actual synthesizer logic
        // For now, create a placeholder answer
        const result = {
            answer: `Based on the analysis of ${state.strategies.length} strategies, here is a synthesized answer to: "${state.user_query}"\n\n` +
                    `The orchestrator identified ${state.entities_found.length} entities and ${state.predicates_found.length} predicates. ` +
                    `${state.communities_identified.length} communities were identified for analysis.\n\n` +
                    `[Full implementation pending - see agents/synthesizer.ts]`,
            synthesis_quality: "basic",
            files_read: state.markdown_files.length,
            results_analyzed: state.total_results_count,
        };

        // Update state with synthesizer results
        const finalState = updateStateFromSynthesizer(updatedState, result);

        console.log(`\n✅ Synthesizer complete:`);
        console.log(`   - Files read: ${finalState.files_read}`);
        console.log(`   - Results analyzed: ${finalState.results_analyzed}`);
        console.log(`   - Answer quality: ${finalState.synthesis_quality}`);

        return finalState;

    } catch (error) {
        console.error(`\n❌ Synthesizer error: ${error}`);
        
        return {
            ...state,
            status: "error",
            error: `Synthesizer failed: ${error instanceof Error ? error.message : String(error)}`,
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
    state = await orchestratorNode(state);

    // Check if we should continue
    let nextNode = shouldContinueAfterOrchestrator(state);

    if (nextNode === "END") {
        return state;
    }

    // Execute workers if needed
    if (nextNode === "workers") {
        state = await workersNode(state);
        nextNode = shouldContinueAfterWorkers(state);

        if (nextNode === "END") {
            return state;
        }
    }

    // Execute synthesizer
    if (nextNode === "synthesizer") {
        state = await synthesizerNode(state);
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
