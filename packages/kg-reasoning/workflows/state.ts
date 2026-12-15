/**
 * State definition for multi-agent reasoning workflow.
 *
 * TS port of state.py, aligned with the new preprocessor -> orchestrator
 * -> workers -> aggregator -> synthesizer pipeline.
 *
 * CHANGES FROM THE PREVIOUS TS VERSION (matching state.py's own change list):
 * - Added preprocessor community/chunk fields: communityLabels (human-
 *   readable village names for the aggregator's heading), entitiesByCommunity
 *   / predicatesByCommunity (per-community canonical ID grouping, what lets
 *   the orchestrator build balanced per-community specs for comparison
 *   queries), chunkIds / chunkDetails / chunkTexts (the preprocessor's own
 *   S3 fetch — see preprocessor.ts Step 9 — giving the aggregator real
 *   reference text instead of nothing).
 * - Added rawEntityNames / rawPredicateNames: raw surface forms preserved
 *   alongside canonical IDs, needed for the raw->canonical link lines the
 *   aggregator renders.
 * - Renamed the orchestrator's primary output field to workerSpecs
 *   (structured {tool, ...params} dicts the worker dispatches via
 *   TOOL_MAP), with `strategies` kept as a backward-compatible alias
 *   (same array reference) so any code still reading the old field name
 *   keeps working during migration.
 * - Added aggregatedFilepath / aggregatedResultCount: the single ranked/
 *   deduplicated markdown file the aggregator produces, consumed directly
 *   by the simplified synthesizer (no ReAct tool-calling needed there
 *   anymore — see synthesizer.ts).
 * - Added updateStateFromAggregator.
 *
 * PRESERVED TS-SPECIFIC FIELDS (no Python equivalent — these reflect this
 * being a Lambda/streaming production system, not removed):
 * - requestId: per-invocation file isolation (/tmp/{requestId}/ paths).
 * - chatHistory / ChatTurn: cross-turn reference resolution for a
 *   multi-turn chat product — Python's synthesizer.py has no chat history
 *   support; this is a genuine TS-only feature, preserved exactly as before.
 * - llmModelWorker: kept for config-passing API compatibility even though
 *   workers make no LLM call (matching worker.py exactly).
 */

/**
 * A single prior conversation turn, sent compact from the client.
 * Used to resolve cross-turn references ("it", "that", "the above").
 *
 * role: "system" is used exclusively for a digest entry — a condensed
 * summary of older turns covering BOTH sides of the exchange (what the
 * user asked and what was answered), not something either party actually
 * said. "assistant" would misleadingly suggest the digest text was
 * something the assistant claimed; "system" reads correctly as background
 * framing instead. isDigest is redundant with role === "system" today but
 * kept as an explicit, self-documenting flag so a consumer doesn't have to
 * infer "this turn is a digest" from role alone.
 */
export interface ChatTurn {
    role: "user" | "assistant" | "system";
    content: string;
    isDigest?: boolean;
}

/**
 * A recent turn's content, as input to the classify+expand pre-step's
 * follow-up judgment. Distinct from ChatTurn (which is what the
 * SYNTHESIZER reads) — this carries aggregatedS3Path, which only the
 * classify step and the skip-retrieval path need.
 */
export interface PreviousTurnContext {
    userInput: string;
    aiAnswer: string;
    aggregatedS3Path?: string;
}

/**
 * A single canonical entity/predicate detail entry — canonical_id ->
 * {name, raw_names, score}. raw_names is the raw->canonical linkage used
 * by the aggregator's "raw -> (linked) -> canonical" lines.
 */
export interface CanonicalDetail {
    name: string;
    // English translation of the canonical name, when the registry
    // payload actually has one — see qdrant-tools.ts's getByCanonicalIds.
    // Empty string when absent.
    name_en?: string;
    score?: number;
    raw_names: string[];
}

/** chunk_id -> {score, community_id, quote} — preprocessor's own bookkeeping. */
export interface ChunkDetail {
    score: number | null;
    community_id: string | null;
    quote: string;
}

/** chunk_id -> {community_id, text, s3_key, error} — the preprocessor's S3 fetch result. */
export interface ChunkTextEntry {
    community_id: string | null;
    text: string;
    s3_key?: string;
    error?: string;
}

/**
 * A single worker spec/strategy. Supports BOTH the new tool-shaped spec
 * ({tool: "graph_hop", entity_ids: [...], ...}) the rewritten
 * orchestrator.ts emits as its primary output, and the legacy
 * approach-shaped strategy ({approach: "expansion", canonicalIds: {...}})
 * the ReAct fallback path still produces — worker.ts's normalize() accepts
 * either shape.
 */
export interface Strategy {
    name: string;
    description?: string;
    // New shape
    tool?: string;
    entity_ids?: string[];
    predicate_ids?: string[];
    chunk_ids?: string[];
    community_ids?: string[];
    // Legacy shape
    approach?: string;
    canonicalIds?: { entities: string[]; predicates: string[] };
    canonical_ids?: { entities: string[]; predicates: string[] };
    communityIds?: string[];
    parameters: {
        limit?: number;
        depth?: number;
        predicate_properties?: string[];
        [key: string]: any;
    };
}

/**
 * State for the multi-agent knowledge graph reasoning workflow.
 *
 * Shared across preprocessor, orchestrator, workers, aggregator, and
 * synthesizer.
 */
export interface MultiAgentState {
    // ===== User Input =====
    userQuery: string;
    requestId?: string;
    // chatSessionId / chatTime: generated ONCE in index.ts, before the
    // workflow starts, and threaded through state so aggregatorNode's S3
    // upload key (see aggregator-store.ts's uploadAggregatedFile) and the
    // FINAL persistChatTurn DynamoDB write use the EXACT same timestamp
    // string. Computing chatTime separately at each point (upload time vs.
    // final persist time) would risk a string mismatch that makes
    // aggregatedS3Path point at a key with no matching DynamoDB row.
    chatSessionId?: string;
    chatTime?: string;
    chatHistory?: ChatTurn[];
    llmProvider: string;
    llmModelOrchestrator: string;
    llmModelWorker: string;
    llmModelSynthesizer: string;
    llmModelPreprocessor: string;

    // ===== Qdrant Configuration =====
    qdrantUrl?: string;
    qdrantApiKey?: string;

    // ===== Neo4j Configuration =====
    neo4jUri?: string;
    neo4jUser?: string;
    neo4jPassword?: string;

    // ===== Follow-Up Classification (decided BEFORE preprocessor runs) =====
    // isFollowupQuery / skippedRetrieval are set by the new pre-pipeline
    // classify+expand step in multi-agent-workflow.ts (see
    // classifyAndExpandNode), which combines query expansion with a
    // cheap follow-up classification using the last chat turn — one LLM
    // call doing both jobs, not two. When isFollowupQuery is true AND the
    // previous turn's aggregatedS3Path was actually available to reuse,
    // skippedRetrieval is also true and preprocessor/orchestrator/workers/
    // aggregator are all skipped entirely — the synthesizer runs directly
    // against the previous turn's persisted aggregated content. If
    // isFollowupQuery is true but there was nothing to reuse (e.g. an
    // older session, or the previous turn's S3 upload failed),
    // skippedRetrieval stays false and the full pipeline runs anyway —
    // never guess at an answer with no retrieved grounding at all.
    isFollowupQuery: boolean;
    skippedRetrieval: boolean;
    // Which retrieval route answered this turn: "fast" = evidence passages
    // straight to the synthesizer, "full" = orchestrator/workers/aggregator
    // graph pipeline, "reuse" = follow-up answered from the previous turn's
    // content, "clarify" = asked the user a clarifying question instead.
    retrievalRoute: "fast" | "full" | "reuse" | "clarify" | "registry" | "lead";
    // How the preprocessor resolved community_ids (location string match,
    // no place named, LLM fallback) — for logging/debug metadata.
    preprocessor_community_resolution: string;

    // ===== PreProcessor Outputs =====
    expandedQuery: string;
    // Qdrant evidence_registry point UUIDs for every evidence record that
    // survived the hard community filter — the authoritative reference to
    // which source passages backed this turn's answer, persisted as the
    // DynamoDB `evidence` column (see index.ts's persistChatTurn).
    preprocessor_evidence_ids: string[];
    preprocessor_entity_ids: string[];
    preprocessor_predicate_ids: string[];
    preprocessor_raw_entity_names: string[];
    preprocessor_raw_predicate_names: string[];
    preprocessor_community_ids: string[];
    preprocessor_community_labels: Record<string, string>;
    // Communities the question must cover (comparison / all / multi-
    // community scope); [] for an ordinary question. See agents/coverage.ts.
    preprocessor_coverage_community_ids: string[];
    preprocessor_entity_details: Record<string, CanonicalDetail>;
    preprocessor_predicate_details: Record<string, CanonicalDetail>;
    preprocessor_entities_by_community: Record<string, string[]>;
    preprocessor_predicates_by_community: Record<string, string[]>;
    preprocessor_chunk_ids: string[];
    preprocessor_chunk_details: Record<string, ChunkDetail>;
    preprocessor_chunk_texts: Record<string, ChunkTextEntry>;
    preprocessor_query_type: "pathing" | "exploration" | "community" | "general";
    preprocessor_needs_pathing: boolean;
    preprocessor_needs_community: boolean;

    // ===== Orchestrator Outputs =====
    entitiesFound: string[];
    predicatesFound: string[];
    communitiesIdentified: string[];
    workerSpecs: Strategy[];
    strategies: Strategy[]; // DEPRECATED alias for workerSpecs — same array reference
    orchestratorRawOutput: string;
    resolutionMethod: string;

    // ===== Worker Outputs =====
    workerResults: Array<Record<string, any>>;
    markdownFiles: string[];
    totalResultsCount: number;
    failedStrategies: string[];

    // ===== Aggregator Outputs =====
    aggregatedFilepath: string | null; // local /tmp path — request-scoped, gone after this invocation
    aggregatedResultCount: number;
    // S3 key for THIS turn's aggregated file, set once aggregatorNode
    // uploads it — null until the upload runs, and stays null when
    // AGGREGATED_RESULTS_BUCKET isn't configured (upload is best-effort,
    // see aggregator-store.ts's uploadAggregatedFile). This is what makes
    // a LATER turn's follow-up skip possible: this turn's persisted path
    // becomes "the previous turn's path" once read back from DynamoDB on
    // the next request.
    aggregatedS3Path: string | null;

    // ===== Synthesizer Outputs =====
    finalAnswer: string;
    synthesisQuality: string;
    /** Clickable follow-up questions (or a clarifying question's options) shown under the answer. */
    suggestions: string[];
    filesRead: number;
    resultsAnalyzed: number;

    // ===== Status Tracking =====
    currentStep: string;
    status: "running" | "success" | "error";
    error?: string;
    startedAt: string;
    completedAt?: string;

    // ===== Metadata =====
    workflowVersion: string;
    executionTimeSeconds?: number;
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
 */
export function createInitialState(params: {
    userQuery: string;
    requestId?: string;
    chatSessionId?: string;
    chatTime?: string;
    chatHistory?: ChatTurn[];
    llmProvider?: string;
    llmModelOrchestrator?: string;
    llmModelWorker?: string;
    llmModelSynthesizer?: string;
    llmModelPreprocessor?: string;
    qdrantUrl?: string;
    qdrantApiKey?: string;
    neo4jUri?: string;
    neo4jUser?: string;
    neo4jPassword?: string;
}): MultiAgentState {
    return {
        userQuery: params.userQuery,
        requestId: params.requestId,
        chatSessionId: params.chatSessionId,
        chatTime: params.chatTime,
        chatHistory: params.chatHistory,
        llmProvider: params.llmProvider || "openai",
        llmModelOrchestrator: params.llmModelOrchestrator || "gpt-4",
        llmModelWorker: params.llmModelWorker || "gpt-4",
        llmModelSynthesizer: params.llmModelSynthesizer || "gpt-4",
        llmModelPreprocessor: params.llmModelPreprocessor || "gpt-4o-mini",

        qdrantUrl: params.qdrantUrl,
        qdrantApiKey: params.qdrantApiKey,
        neo4jUri: params.neo4jUri,
        neo4jUser: params.neo4jUser,
        neo4jPassword: params.neo4jPassword,

        isFollowupQuery: false,
        skippedRetrieval: false,
        retrievalRoute: "full",
        preprocessor_community_resolution: "none",

        expandedQuery: "",
        preprocessor_evidence_ids: [],
        preprocessor_entity_ids: [],
        preprocessor_predicate_ids: [],
        preprocessor_raw_entity_names: [],
        preprocessor_raw_predicate_names: [],
        preprocessor_community_ids: [],
        preprocessor_community_labels: {},
        preprocessor_coverage_community_ids: [],
        preprocessor_entity_details: {},
        preprocessor_predicate_details: {},
        preprocessor_entities_by_community: {},
        preprocessor_predicates_by_community: {},
        preprocessor_chunk_ids: [],
        preprocessor_chunk_details: {},
        preprocessor_chunk_texts: {},
        preprocessor_query_type: "general",
        preprocessor_needs_pathing: false,
        preprocessor_needs_community: false,

        entitiesFound: [],
        predicatesFound: [],
        communitiesIdentified: [],
        workerSpecs: [],
        strategies: [],
        orchestratorRawOutput: "",
        resolutionMethod: "",
        workerResults: [],
        markdownFiles: [],
        totalResultsCount: 0,
        failedStrategies: [],
        aggregatedFilepath: null,
        aggregatedS3Path: null,
        aggregatedResultCount: 0,
        finalAnswer: "",
        synthesisQuality: "",
        suggestions: [],
        filesRead: 0,
        resultsAnalyzed: 0,

        currentStep: "initializing",
        status: "running",
        error: undefined,
        startedAt: new Date().toISOString(),
        completedAt: undefined,

        workflowVersion: "2.0.0",
        executionTimeSeconds: undefined,
    };
}

/**
 * Update state with orchestrator results. workerSpecs and strategies both
 * point at the same array — any code still reading the old field name
 * keeps working.
 */
export function updateStateFromOrchestrator(
    state: MultiAgentState,
    orchestratorOutput: OrchestratorResult
): MultiAgentState {
    const specs = orchestratorOutput.strategies || [];
    return {
        ...state,
        entitiesFound: orchestratorOutput.entitiesFound || [],
        predicatesFound: orchestratorOutput.predicatesFound || [],
        communitiesIdentified: orchestratorOutput.communitiesIdentified || [],
        workerSpecs: specs,
        strategies: specs,
        orchestratorRawOutput: orchestratorOutput.rawOutput || "",
        resolutionMethod: orchestratorOutput.resolutionMethod || "unknown",
        currentStep: "orchestrator_complete",
    };
}

/**
 * Update state with pre-processor results, including the new community/
 * chunk fields.
 */
export function updateStateFromPreprocessor(
    state: MultiAgentState,
    preprocessorOutput: Record<string, any>
): MultiAgentState {
    return {
        ...state,
        expandedQuery: preprocessorOutput.expanded_query || "",
        preprocessor_evidence_ids: preprocessorOutput.evidence_ids || [],
        preprocessor_entity_ids: preprocessorOutput.entity_ids || [],
        preprocessor_predicate_ids: preprocessorOutput.predicate_ids || [],
        preprocessor_raw_entity_names: preprocessorOutput.raw_entity_names || [],
        preprocessor_raw_predicate_names: preprocessorOutput.raw_predicate_names || [],
        preprocessor_community_ids: preprocessorOutput.community_ids || [],
        preprocessor_community_labels: preprocessorOutput.community_labels || {},
        preprocessor_coverage_community_ids: preprocessorOutput.coverage_community_ids || [],
        preprocessor_entity_details: preprocessorOutput.entity_details || {},
        preprocessor_predicate_details: preprocessorOutput.predicate_details || {},
        preprocessor_entities_by_community: preprocessorOutput.entities_by_community || {},
        preprocessor_predicates_by_community: preprocessorOutput.predicates_by_community || {},
        preprocessor_chunk_ids: preprocessorOutput.chunk_ids || [],
        preprocessor_chunk_details: preprocessorOutput.chunk_details || {},
        preprocessor_chunk_texts: preprocessorOutput.chunk_texts || {},
        preprocessor_query_type: preprocessorOutput.query_type || "general",
        preprocessor_needs_pathing: preprocessorOutput.needs_pathing || false,
        preprocessor_needs_community: preprocessorOutput.needs_community || false,
        preprocessor_community_resolution: preprocessorOutput.community_resolution || "none",
        currentStep: "preprocessor_complete",
    };
}

/**
 * Update state with a worker's results.
 */
export function updateStateFromWorker(
    state: MultiAgentState,
    workerOutput: Record<string, any>
): MultiAgentState {
    const workerResults = [...state.workerResults, workerOutput];

    const markdownFiles = workerOutput.markdownFile
        ? [...state.markdownFiles, workerOutput.markdownFile]
        : state.markdownFiles;

    // workerOutput.resultsCount is set by worker.ts's executeStrategy
    // (fixed: previously never returned, so this was always 0 regardless
    // of how many results a strategy found).
    const totalResultsCount = state.totalResultsCount + (workerOutput.resultsCount || 0);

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
 * Update state with the aggregator's single ranked/deduplicated file.
 *
 * NEW — the previous TS architecture had no aggregator step at all;
 * workers fed directly into the synthesizer's own ReAct tool-calling loop.
 */
export function updateStateFromAggregator(
    state: MultiAgentState,
    aggregatorOutput: { filepath: string | null; result_count: number }
): MultiAgentState {
    return {
        ...state,
        aggregatedFilepath: aggregatorOutput.filepath,
        aggregatedResultCount: aggregatorOutput.result_count || 0,
        currentStep: "aggregator_complete",
    };
}

/**
 * Update state with synthesizer results.
 */
export function updateStateFromSynthesizer(
    state: MultiAgentState,
    synthesizerOutput: Record<string, any>
): MultiAgentState {
    const completedAt = new Date().toISOString();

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