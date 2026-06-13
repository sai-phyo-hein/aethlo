/**
 * State definition for multi-agent reasoning workflow.
 * 
 * Defines the shared state structure used across orchestrator, worker, and synthesizer agents.
 */

/**
 * A single prior conversation turn, sent compact from the client.
 * Used to resolve cross-turn references ("it", "that", "the above").
 */
export interface ChatTurn {
    role: "user" | "assistant";
    content: string;
}

export interface Strategy {
    name: string;
    description: string;
    approach: string;
    canonicalIds: {
        entities: string[];
        predicates: string[];
    };
    communityIds: string[];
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
    userQuery: string; // Original user question
    requestId?: string; // Request ID for file isolation (used for /tmp/{requestId}/ paths)
    chatHistory?: ChatTurn[]; // Compact prior turns (for resolving cross-turn references)
    llmProvider: string; // LLM provider (e.g., "openai")
    llmModelOrchestrator: string; // Model for orchestrator
    llmModelWorker: string; // Model for workers
    llmModelSynthesizer: string; // Model for synthesizer

    // ===== Qdrant Configuration =====
    qdrantUrl?: string;
    qdrantApiKey?: string;

    // ===== Neo4j Configuration =====
    neo4jUri?: string;
    neo4jUser?: string;
    neo4jPassword?: string;

    // ===== PreProcessor Outputs =====
    preprocessor_entity_ids: string[];
    preprocessor_predicate_ids: string[];
    preprocessor_community_ids: string[];
    preprocessor_entity_details: Record<string, any>;
    preprocessor_predicate_details: Record<string, any>;
    preprocessor_evidence_ids: string[];
    preprocessor_query_type: string;
    preprocessor_needs_pathing: boolean;
    preprocessor_needs_community: boolean;
    preprocessor_expanded_query: string;

    // ===== Orchestrator Outputs =====
    entitiesFound: string[]; // List of canonical entity IDs
    predicatesFound: string[]; // List of canonical predicate IDs
    communitiesIdentified: string[]; // List of community IDs
    strategies: Strategy[]; // List of query strategies (max 5)
    orchestratorRawOutput: string; // Raw output from orchestrator
    resolutionMethod: string; // How entities/predicates were resolved: "matched", "partial_match", "label_group_expansion", "fallback_top_connected"
    
    // ===== Worker Outputs =====
    workerResults: Array<Record<string, any>>; // Results from each worker
    markdownFiles: string[]; // Paths to created markdown files
    totalResultsCount: number; // Total number of query results across all workers
    failedStrategies: string[]; // Names of strategies that failed
    
    // ===== Synthesizer Outputs =====
    finalAnswer: string; // Synthesized final answer
    synthesisQuality: string; // Quality assessment (high/medium/basic/poor)
    filesRead: number; // Number of markdown files read
    resultsAnalyzed: number; // Number of individual results analyzed
    
    // ===== Status Tracking =====
    currentStep: string; // Current workflow step
    status: "running" | "success" | "error"; // Overall status
    error?: string; // Error message if status is error
    startedAt: string; // ISO timestamp when workflow started
    completedAt?: string; // ISO timestamp when workflow completed
    
    // ===== Metadata =====
    workflowVersion: string; // Version of the workflow
    executionTimeSeconds?: number; // Total execution time
}

export interface OrchestratorResult {
    queryType?: string;
    entitiesFound: string[];
    predicatesFound: string[];
    communitiesIdentified: string[];
    strategies: Strategy[];
    resolutionMethod?: string;
    rawOutput?: string;
    userQuery?: string;
}

/**
 * Create initial state for the workflow.
 * 
 * @param userQuery - The user's question
 * @param requestId - Request ID for file isolation
 * @param llmProvider - LLM provider to use (default: "openai")
 * @param llmModelOrchestrator - Model for orchestrator agent (default: "gpt-4")
 * @param llmModelWorker - Model for workers agents (default: "gpt-4")
 * @param llmModelSynthesizer - Model for synthesizer agent (default: "gpt-4")
 * @param qdrantUrl - Qdrant server URL
 * @param qdrantApiKey - Qdrant API key
 * @param neo4jUri - Neo4j server URI
 * @param neo4jUser - Neo4j username
 * @param neo4jPassword - Neo4j password
 * @returns Initial state dictionary
 */
export function createInitialState(params: {
    userQuery: string;
    requestId?: string;
    chatHistory?: ChatTurn[];
    llmProvider?: string;
    llmModelOrchestrator?: string;
    llmModelWorker?: string;
    llmModelSynthesizer?: string;
    qdrantUrl?: string;
    qdrantApiKey?: string;
    neo4jUri?: string;
    neo4jUser?: string;
    neo4jPassword?: string;
}): MultiAgentState {
    return {
        // User input
        userQuery: params.userQuery,
        requestId: params.requestId,
        chatHistory: params.chatHistory,
        llmProvider: params.llmProvider || "openai",
        llmModelOrchestrator: params.llmModelOrchestrator || "gpt-4",
        llmModelWorker: params.llmModelWorker || "gpt-4",
        llmModelSynthesizer: params.llmModelSynthesizer || "gpt-4",

        // Configuration
        qdrantUrl: params.qdrantUrl,
        qdrantApiKey: params.qdrantApiKey,
        neo4jUri: params.neo4jUri,
        neo4jUser: params.neo4jUser,
        neo4jPassword: params.neo4jPassword,

        // PreProcessor outputs
        preprocessor_entity_ids: [],
        preprocessor_predicate_ids: [],
        preprocessor_community_ids: [],
        preprocessor_entity_details: {},
        preprocessor_predicate_details: {},
        preprocessor_evidence_ids: [],
        preprocessor_query_type: "general",
        preprocessor_needs_pathing: false,
        preprocessor_needs_community: false,
        preprocessor_expanded_query: "",

        // Initialize outputs
        entitiesFound: [],
        predicatesFound: [],
        communitiesIdentified: [],
        strategies: [],
        orchestratorRawOutput: "",
        resolutionMethod: "",
        workerResults: [],
        markdownFiles: [],
        totalResultsCount: 0,
        failedStrategies: [],
        finalAnswer: "",
        synthesisQuality: "",
        filesRead: 0,
        resultsAnalyzed: 0,
        
        // Status
        currentStep: "initializing",
        status: "running",
        error: undefined,
        startedAt: new Date().toISOString(),
        completedAt: undefined,
        
        // Metadata
        workflowVersion: "1.0.0",
        executionTimeSeconds: undefined,
    };
}

/**
 * Update state with orchestrator results.
 *
 * @param state - Current state
 * @param orchestratorOutput - Output from orchestrator agent
 * @returns Updated state
 */
export function updateStateFromOrchestrator(
    state: MultiAgentState,
    orchestratorOutput: OrchestratorResult
): MultiAgentState {
    return {
        ...state,
        entitiesFound: orchestratorOutput.entitiesFound || [],
        predicatesFound: orchestratorOutput.predicatesFound || [],
        communitiesIdentified: orchestratorOutput.communitiesIdentified || [],
        strategies: orchestratorOutput.strategies || [],
        orchestratorRawOutput: orchestratorOutput.rawOutput || "",
        resolutionMethod: orchestratorOutput.resolutionMethod || "unknown",
        currentStep: "orchestrator_complete",
    };
}

/**
 * Update state with pre-processor results.
 *
 * @param state - Current state
 * @param preprocessorOutput - Output from PreProcessor.run()
 * @returns Updated state
 */
export function updateStateFromPreprocessor(
    state: MultiAgentState,
    preprocessorOutput: Record<string, any>
): MultiAgentState {
    return {
        ...state,
        preprocessor_entity_ids: preprocessorOutput.entity_ids || [],
        preprocessor_predicate_ids: preprocessorOutput.predicate_ids || [],
        preprocessor_community_ids: preprocessorOutput.community_ids || [],
        preprocessor_entity_details: preprocessorOutput.entity_details || {},
        preprocessor_predicate_details: preprocessorOutput.predicate_details || {},
        preprocessor_evidence_ids: preprocessorOutput.evidence_ids || [],
        preprocessor_query_type: preprocessorOutput.query_type || "general",
        preprocessor_needs_pathing: preprocessorOutput.needs_pathing || false,
        preprocessor_needs_community: preprocessorOutput.needs_community || false,
        preprocessor_expanded_query: preprocessorOutput.expanded_query || "",
        currentStep: "preprocessor_complete",
    };
}

/**
 * Update state with a worker's results.
 * 
 * @param state - Current state
 * @param workerOutput - Output from a worker agent
 * @returns Updated state
 */
export function updateStateFromWorker(
    state: MultiAgentState,
    workerOutput: Record<string, any>
): MultiAgentState {
    // Append worker result
    const workerResults = [...state.workerResults, workerOutput];
    
    // Track markdown files
    const markdownFiles = workerOutput.markdownFile
        ? [...state.markdownFiles, workerOutput.markdownFile]
        : state.markdownFiles;
    
    // Track results count
    const totalResultsCount = state.totalResultsCount + (workerOutput.resultsCount || 0);
    
    // Track failures
    const failedStrategies = workerOutput.status !== "success"
        ? [...state.failedStrategies, workerOutput.strategyName || "unknown"]
        : state.failedStrategies;
    
    return {
        ...state,
        workerResults,
        markdownFiles,
        totalResultsCount,
        failedStrategies,
    };
}

/**
 * Update state with synthesizer results.
 * 
 * @param state - Current state
 * @param synthesizerOutput - Output from synthesizer agent
 * @returns Updated state
 */
export function updateStateFromSynthesizer(
    state: MultiAgentState,
    synthesizerOutput: Record<string, any>
): MultiAgentState {
    const completedAt = new Date().toISOString();
    
    // Calculate execution time
    let executionTimeSeconds: number | undefined = undefined;
    if (state.startedAt && completedAt) {
        const start = new Date(state.startedAt);
        const end = new Date(completedAt);
        executionTimeSeconds = (end.getTime() - start.getTime()) / 1000;
    }
    
    return {
        ...state,
        finalAnswer: synthesizerOutput.answer || "",
        synthesisQuality: synthesizerOutput.synthesisQuality || "unknown",
        filesRead: synthesizerOutput.filesRead || 0,
        resultsAnalyzed: synthesizerOutput.resultsAnalyzed || 0,
        currentStep: "complete",
        status: "success",
        completedAt,
        executionTimeSeconds,
    };
}