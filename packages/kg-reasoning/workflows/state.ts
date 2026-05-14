interface Strategy {
    name: string;
    description: string;
    approach: string;
    canonical_ids: {
        entities: string[];
        predicates: string[];
    },
    community_ids: string[];
    "parameters": {"limit": 50}
}

interface MultiAgentState {
    user_query: string;
    strategies: Strategy[];
    entities_found: string[];
    predicates_found: string[];
    communtities_identified: string[];
    failed_strategies: string[];
    final_answer: string;
    status: "running" | "error" | "complete";
    current_step: string;
    error?: string;
}