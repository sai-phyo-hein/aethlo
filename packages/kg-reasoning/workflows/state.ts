/**
 * State definition for multi-agent reasoning workflow.
 * 
 * Defines the shared state structure used across orchestrator, worker, and synthesizer agents.
 */

export interface Strategy {
    name: string;
    description: string;
    approach: string;
    canonical_ids: {
        entities: string[];
        predicates: string[];
    };
    community_ids: string[];
    parameters: {
        limit?: number;
        depth?: number;
        [key: string]: any;
    };
}

/**
 * State for the multi-agent knowledge graph reasoning workflow.
 * 
 * This state is shared across all agents in the workflow and contains:
 * - User input and configuration
 * - Orchestrator outputs (entities, predicates, strategies)
 * - Worker outputs (query results, markdown files)
 * - Synthesizer outputs (final answer)
 * - Status and error tracking
 */
export interface MultiAgentState {
    // ===== User Input =====
    user_query: string; // Original user question
    llm_provider: string; // LLM provider (e.g., "openai")
    llm_model_orchestrator: string; // Model for orchestrator
    llm_model_worker: string; // Model for workers
    llm_model_synthesizer: string; // Model for synthesizer
    
    // ===== Qdrant Configuration =====
    qdrant_url?: string;
    qdrant_api_key?: string;
    
    // ===== Neo4j Configuration =====
    neo4j_uri?: string;
    neo4j_user?: string;
    neo4j_password?: string;
    
    // ===== Orchestrator Outputs =====
    entities_found: string[]; // List of canonical entity IDs
    predicates_found: string[]; // List of canonical predicate IDs
    communities_identified: string[]; // List of community IDs
    strategies: Strategy[]; // List of query strategies (max 5)
    orchestrator_raw_output: string; // Raw output from orchestrator
    resolution_method: string; // How entities/predicates were resolved: "matched", "partial_match", "label_group_expansion", "fallback_top_connected"
    
    // ===== Worker Outputs =====
    worker_results: Array<Record<string, any>>; // Results from each worker
    markdown_files: string[]; // Paths to created markdown files
    total_results_count: number; // Total number of query results across all workers
    failed_strategies: string[]; // Names of strategies that failed
    
    // ===== Synthesizer Outputs =====
    final_answer: string; // Synthesized final answer
    synthesis_quality: string; // Quality assessment (high/medium/basic/poor)
    files_read: number; // Number of markdown files read
    results_analyzed: number; // Number of individual results analyzed
    
    // ===== Status Tracking =====
    current_step: string; // Current workflow step
    status: "running" | "success" | "error"; // Overall status
    error?: string; // Error message if status is error
    started_at: string; // ISO timestamp when workflow started
    completed_at?: string; // ISO timestamp when workflow completed
    
    // ===== Metadata =====
    workflow_version: string; // Version of the workflow
    execution_time_seconds?: number; // Total execution time
}

export interface OrchestratorResult {
    query_type?: string;
    entities_found: string[];
    predicates_found: string[];
    communities_identified: string[];
    strategies: Strategy[];
    resolution_method?: string;
    raw_output?: string;
    user_query?: string;
}

/**
 * Create initial state for the workflow.
 * 
 * @param user_query - The user's question
 * @param llm_provider - LLM provider to use (default: "openai")
 * @param llm_model_orchestrator - Model for orchestrator agent (default: "gpt-4")
 * @param llm_model_worker - Model for worker agents (default: "gpt-4")
 * @param llm_model_synthesizer - Model for synthesizer agent (default: "gpt-4")
 * @param qdrant_url - Qdrant server URL
 * @param qdrant_api_key - Qdrant API key
 * @param neo4j_uri - Neo4j server URI
 * @param neo4j_user - Neo4j username
 * @param neo4j_password - Neo4j password
 * @returns Initial state dictionary
 */
export function createInitialState(params: {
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
}): MultiAgentState {
    return {
        // User input
        user_query: params.user_query,
        llm_provider: params.llm_provider || "openai",
        llm_model_orchestrator: params.llm_model_orchestrator || "gpt-4",
        llm_model_worker: params.llm_model_worker || "gpt-4",
        llm_model_synthesizer: params.llm_model_synthesizer || "gpt-4",
        
        // Configuration
        qdrant_url: params.qdrant_url,
        qdrant_api_key: params.qdrant_api_key,
        neo4j_uri: params.neo4j_uri,
        neo4j_user: params.neo4j_user,
        neo4j_password: params.neo4j_password,
        
        // Initialize outputs
        entities_found: [],
        predicates_found: [],
        communities_identified: [],
        strategies: [],
        orchestrator_raw_output: "",
        resolution_method: "",
        worker_results: [],
        markdown_files: [],
        total_results_count: 0,
        failed_strategies: [],
        final_answer: "",
        synthesis_quality: "",
        files_read: 0,
        results_analyzed: 0,
        
        // Status
        current_step: "initializing",
        status: "running",
        error: undefined,
        started_at: new Date().toISOString(),
        completed_at: undefined,
        
        // Metadata
        workflow_version: "1.0.0",
        execution_time_seconds: undefined,
    };
}

/**
 * Update state with orchestrator results.
 * 
 * @param state - Current state
 * @param orchestrator_output - Output from orchestrator agent
 * @returns Updated state
 */
export function updateStateFromOrchestrator(
    state: MultiAgentState,
    orchestrator_output: OrchestratorResult
): MultiAgentState {
    return {
        ...state,
        entities_found: orchestrator_output.entities_found || [],
        predicates_found: orchestrator_output.predicates_found || [],
        communities_identified: orchestrator_output.communities_identified || [],
        strategies: orchestrator_output.strategies || [],
        orchestrator_raw_output: orchestrator_output.raw_output || "",
        resolution_method: orchestrator_output.resolution_method || "unknown",
        current_step: "orchestrator_complete",
    };
}

/**
 * Update state with a worker's results.
 * 
 * @param state - Current state
 * @param worker_output - Output from a worker agent
 * @returns Updated state
 */
export function updateStateFromWorker(
    state: MultiAgentState,
    worker_output: Record<string, any>
): MultiAgentState {
    // Append worker result
    const worker_results = [...state.worker_results, worker_output];
    
    // Track markdown files
    const markdown_files = worker_output.markdown_file
        ? [...state.markdown_files, worker_output.markdown_file]
        : state.markdown_files;
    
    // Track results count
    const total_results_count = state.total_results_count + (worker_output.results_count || 0);
    
    // Track failures
    const failed_strategies = worker_output.status !== "success"
        ? [...state.failed_strategies, worker_output.strategy_name || "unknown"]
        : state.failed_strategies;
    
    return {
        ...state,
        worker_results,
        markdown_files,
        total_results_count,
        failed_strategies,
    };
}

/**
 * Update state with synthesizer results.
 * 
 * @param state - Current state
 * @param synthesizer_output - Output from synthesizer agent
 * @returns Updated state
 */
export function updateStateFromSynthesizer(
    state: MultiAgentState,
    synthesizer_output: Record<string, any>
): MultiAgentState {
    const completed_at = new Date().toISOString();
    
    // Calculate execution time
    let execution_time_seconds: number | undefined = undefined;
    if (state.started_at && completed_at) {
        const start = new Date(state.started_at);
        const end = new Date(completed_at);
        execution_time_seconds = (end.getTime() - start.getTime()) / 1000;
    }
    
    return {
        ...state,
        final_answer: synthesizer_output.answer || "",
        synthesis_quality: synthesizer_output.synthesis_quality || "unknown",
        files_read: synthesizer_output.files_read || 0,
        results_analyzed: synthesizer_output.results_analyzed || 0,
        current_step: "complete",
        status: "success",
        completed_at,
        execution_time_seconds,
    };
}