/**
 * Qdrant tools for multi-agent reasoning system.
 *
 * Provides LangChain tools for querying Qdrant vector registries to find canonical
 * IDs for entities, predicates, communities, and labels.
 *
 * All exports are proper LangChain `tool()` objects with Zod schemas so they can
 * be passed directly to `createAgent({ tools: [...] })` without causing malformed
 * OpenAI tool-call payloads.
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import path from "path";
import { promises as fs } from "fs";
import { QdrantClient } from "@qdrant/js-client-rest";
import { getEmbeddingClient, fetchSecret } from "@utils/model-setup";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

interface RegistrySpec {
    collectionName: string;
    vectorNames: string[];
}

interface RegistrySpecs {
    [key: string]: RegistrySpec;
}

interface QueryResult {
    query: string;
    canonical_id: string;
    name: string;
    score: number;
    metadata: Record<string, any>;
}

interface CommunityMetadataResult {
    community_id: string;
    metadata: Record<string, any>;
}

interface LabelResult {
    canonical_id: string;
    name: string;
    group: string;
    label: string;
    type: string;
    metadata: Record<string, any>;
}

interface EntityResult {
    canonical_id: string;
    name: string;
    label: string;
    type: string;
    metadata: Record<string, any>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Manager class
// ─────────────────────────────────────────────────────────────────────────────

class QdrantToolsManager {
    qdrantUrl?: string;
    qdrantApiKey?: string;
    registryInfoDir: string;
    client: QdrantClient | null = null;
    registrySpecs: RegistrySpecs | null = null;
    private initialized: boolean = false;
    private initPromise: Promise<void> | null = null;

    constructor(qdrantUrl?: string, qdrantApiKey?: string) {
        this.qdrantUrl = qdrantUrl;
        this.qdrantApiKey = qdrantApiKey;

        // Navigate up from packages/kg-reasoning/agents/tools/ to project root
        this.registryInfoDir = path.join(__dirname, "..", "..", "..", "..", "..", "registry_info");
        // Client will be initialized lazily on first use
    }

    /**
     * Ensure Qdrant client is initialized with credentials from Secrets Manager.
     * This method is idempotent and can be called multiple times safely.
     */
    private async ensureInitialized(): Promise<void> {
        if (this.initialized && this.client) {
            return;
        }

        // If initialization is in progress, wait for it
        if (this.initPromise) {
            return this.initPromise;
        }

        // Start initialization
        this.initPromise = (async () => {
            console.log("[Qdrant] Initializing connection...");

            // Fetch credentials from Secrets Manager if not provided
            const url = this.qdrantUrl || await fetchSecret("QDRANT_URL").catch(() => "");
            const apiKey = this.qdrantApiKey || await fetchSecret("QDRANT_API_KEY").catch(() => "");

            console.log(`[Qdrant] Connecting to ${url}`);

            // Create client
            this.client = new QdrantClient({
                url,
                apiKey,
            });
            this.initialized = true;

            console.log("[Qdrant] ✓ Connection initialized successfully");
        })();

        await this.initPromise;
    }

    async loadRegistrySpecs(): Promise<RegistrySpecs> {
        if (this.registrySpecs) return this.registrySpecs;

        const specs: RegistrySpecs = {};
        const registryKeys = [
            "entity_registry",
            "predicate_registry",
            "metadata_registry",
            "label_registry",
        ];

        for (const registryKey of registryKeys) {
            try {
                const specFile = path.join(this.registryInfoDir, `${registryKey}.json`);
                const txt = await fs.readFile(specFile, "utf8");
                const data = JSON.parse(txt);

                const vectorNames = [
                    data.vector_name,
                    data.vector_name_en,
                    data.vector_name_th,
                ].filter((v): v is string => typeof v === "string");

                specs[registryKey] = {
                    collectionName: data.collection_name,
                    vectorNames,
                };
            } catch {
                // ignore missing registries
            }
        }

        this.registrySpecs = specs;
        return specs;
    }

    /**
     * Get embeddings for texts using the configured EMBEDDING_PROVIDER.
     */
    async getEmbeddings(texts: string[]): Promise<number[][]> {
        try {
            const client = await getEmbeddingClient();
            const response = await client.embeddings.create({
                model: process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small",
                input: texts,
            });
            return response.data.map((item: any) => item.embedding);
        } catch (e) {
            console.warn(`Warning: Failed to get embeddings: ${e}`);
            // Fallback: random embeddings matching text-embedding-3-small dimensions
            return texts.map(() => Array.from({ length: 1536 }, () => Math.random()));
        }
    }

    /**
     * Get canonical entity IDs from entity_registry.
     */
    async getCanonicalEntities(
        entityNames: string[],
        limit: number = 5,
        threshold: number = 0.7
    ): Promise<QueryResult[]> {
        await this.ensureInitialized();
        if (!entityNames.length) return [];

        const results: QueryResult[] = [];
        const embeddings = await this.getEmbeddings(entityNames);
        const specs = await this.loadRegistrySpecs();
        const spec = specs["entity_registry"];

        if (!spec) {
            console.warn("Warning: entity_registry spec not found");
            return [];
        }

        for (let i = 0; i < entityNames.length; i++) {
            const entityName = entityNames[i];
            const embedding = embeddings[i];

            try {
                const seen: Record<string, number> = {};
                const pointsById: Record<string, any> = {};

                for (const vectorName of spec.vectorNames) {
                    const searchResults = await this.client!.query(spec.collectionName, {
                        query: embedding,
                        using: vectorName,
                        limit,
                        with_payload: true,
                    });

                    for (const point of searchResults.points || []) {
                        if (point.score >= threshold) {
                            const cid = (point.payload?.canonical_id as string) || String(point.id);
                            if (!(cid in seen) || point.score > seen[cid]) {
                                seen[cid] = point.score;
                                pointsById[cid] = point;
                            }
                        }
                    }
                }

                for (const point of Object.values(pointsById)) {
                    results.push({
                        query: entityName,
                        canonical_id: (point.payload?.canonical_id as string) || String(point.id),
                        name: (point.payload?.name as string) || "",
                        score: point.score,
                        metadata: point.payload as Record<string, any>,
                    });
                }
            } catch (e) {
                console.warn(`Warning: Failed to query entity '${entityName}': ${e}`);
            }
        }

        return results;
    }

    /**
     * Get canonical predicate IDs from predicate_registry.
     */
    async getCanonicalPredicates(
        predicateNames: string[],
        limit: number = 5,
        threshold: number = 0.7
    ): Promise<QueryResult[]> {
        await this.ensureInitialized();
        if (!predicateNames.length) return [];

        const results: QueryResult[] = [];
        const embeddings = await this.getEmbeddings(predicateNames);
        const specs = await this.loadRegistrySpecs();
        const spec = specs["predicate_registry"];

        if (!spec) {
            console.warn("Warning: predicate_registry spec not found");
            return [];
        }

        for (let i = 0; i < predicateNames.length; i++) {
            const predicateName = predicateNames[i];
            const embedding = embeddings[i];

            try {
                const seen: Record<string, number> = {};
                const pointsById: Record<string, any> = {};

                for (const vectorName of spec.vectorNames) {
                    const searchResults = await this.client!.query(spec.collectionName, {
                        query: embedding,
                        using: vectorName,
                        limit,
                        with_payload: true,
                    });

                    for (const point of searchResults.points || []) {
                        if (point.score >= threshold) {
                            const cid = (point.payload?.canonical_id as string) || String(point.id);
                            if (!(cid in seen) || point.score > seen[cid]) {
                                seen[cid] = point.score;
                                pointsById[cid] = point;
                            }
                        }
                    }
                }

                for (const point of Object.values(pointsById)) {
                    results.push({
                        query: predicateName,
                        canonical_id: (point.payload?.canonical_id as string) || String(point.id),
                        name: (point.payload?.name as string) || "",
                        score: point.score,
                        metadata: point.payload as Record<string, any>,
                    });
                }
            } catch (e) {
                console.warn(`Warning: Failed to query predicate '${predicateName}': ${e}`);
            }
        }

        return results;
    }

    /**
     * Get community metadata from metadata_registry.
     */
    async getCommunityMetadata(
        communityIds?: string[],
        limit: number = 100
    ): Promise<CommunityMetadataResult[]> {
        await this.ensureInitialized();
        try {
            const specs = await this.loadRegistrySpecs();
            const spec = specs["metadata_registry"];

            if (!spec) {
                console.warn("Warning: metadata_registry spec not found");
                return [];
            }

            const results: CommunityMetadataResult[] = [];
            let offset: number | null | undefined = 0;

            if (communityIds && communityIds.length > 0) {
                // Filtered scroll: only return matching community IDs
                while (offset !== null && offset !== undefined) {
                    const scrollResult = await this.client!.scroll(spec.collectionName, {
                        limit: 100,
                        offset: offset || null,
                        with_payload: true,
                    });

                    for (const point of scrollResult.points || []) {
                        const communityId = point.payload?.community_id as string;
                        if (communityIds.includes(communityId)) {
                            results.push({
                                community_id: communityId,
                                metadata: point.payload as Record<string, any>,
                            });
                        }
                        if (results.length >= limit) return results;
                    }

                    offset = scrollResult.next_page_offset as number | null | undefined;
                }
            } else {
                // Unfiltered scroll: return up to limit
                while (results.length < limit && offset !== null && offset !== undefined) {
                    const scrollResult = await this.client!.scroll(spec.collectionName, {
                        limit: Math.min(100, limit - results.length),
                        offset: offset || null,
                        with_payload: true,
                    });

                    for (const point of scrollResult.points || []) {
                        results.push({
                            community_id: (point.payload?.community_id as string) || "",
                            metadata: point.payload as Record<string, any>,
                        });
                    }

                    offset = scrollResult.next_page_offset as number | null | undefined;
                }
            }

            return results;
        } catch (e) {
            console.warn(`Warning: Failed to query metadata registry: ${e}`);
            return [];
        }
    }

    /**
     * Get all unique community IDs from metadata_registry.
     */
    async getAllCommunityIds(): Promise<string[]> {
        await this.ensureInitialized();
        try {
            const specs = await this.loadRegistrySpecs();
            const spec = specs["metadata_registry"];

            if (!spec) {
                console.warn("Warning: metadata_registry spec not found");
                return [];
            }

            const communityIds = new Set<string>();
            let offset: number | null | undefined = 0;

            while (offset !== null && offset !== undefined) {
                const scrollResult = await this.client!.scroll(spec.collectionName, {
                    limit: 100,
                    offset: offset || null,
                    with_payload: true,
                });

                for (const point of scrollResult.points || []) {
                    const communityId = point.payload?.community_id as string;
                    if (communityId) communityIds.add(communityId);
                }

                offset = scrollResult.next_page_offset as number | null | undefined;
            }

            return Array.from(communityIds).sort();
        } catch (e) {
            console.warn(`Warning: Failed to query all community IDs: ${e}`);
            return [];
        }
    }

    /**
     * Get labels from label_registry filtered by group.
     */
    async getLabelsByGroup(
        labelGroup: string,
        limit: number = 50
    ): Promise<LabelResult[]> {
        await this.ensureInitialized();
        if (!labelGroup) return [];

        try {
            const specs = await this.loadRegistrySpecs();
            const spec = specs["label_registry"];

            if (!spec) {
                console.warn("Warning: label_registry spec not found");
                return [];
            }

            const results: LabelResult[] = [];
            let offset: number | null | undefined = 0;

            while (results.length < limit && offset !== null && offset !== undefined) {
                const scrollResult = await this.client!.scroll(spec.collectionName, {
                    filter: {
                        must: [{ key: "group", match: { value: labelGroup } }],
                    },
                    limit: Math.min(100, limit - results.length),
                    offset: offset || null,
                    with_payload: true,
                });

                for (const point of scrollResult.points || []) {
                    results.push({
                        canonical_id: (point.payload?.canonical_id as string) || String(point.id),
                        name: (point.payload?.name as string) || "",
                        group: (point.payload?.group as string) || "",
                        label: (point.payload?.label as string) || "",
                        type: (point.payload?.type as string) || "",
                        metadata: point.payload as Record<string, any>,
                    });
                }

                offset = scrollResult.next_page_offset as number | null | undefined;
            }

            return results;
        } catch (e) {
            console.warn(`Warning: Failed to query labels by group '${labelGroup}': ${e}`);
            return [];
        }
    }

    /**
     * Get entities from entity_registry filtered by label.
     */
    async getEntitiesByLabels(
        labelNames: string[],
        limit: number = 50
    ): Promise<EntityResult[]> {
        await this.ensureInitialized();
        if (!labelNames.length) return [];

        const results: EntityResult[] = [];

        try {
            const specs = await this.loadRegistrySpecs();
            const spec = specs["entity_registry"];

            if (!spec) {
                console.warn("Warning: entity_registry spec not found");
                return [];
            }

            for (const labelName of labelNames) {
                let offset: number | null | undefined = 0;
                const labelResults: EntityResult[] = [];

                while (labelResults.length < limit && offset !== null && offset !== undefined) {
                    const scrollResult = await this.client!.scroll(spec.collectionName, {
                        filter: {
                            must: [{ key: "label", match: { value: labelName } }],
                        },
                        limit: Math.min(100, limit - labelResults.length),
                        offset: offset || null,
                        with_payload: true,
                    });

                    for (const point of scrollResult.points || []) {
                        labelResults.push({
                            canonical_id: (point.payload?.canonical_id as string) || String(point.id),
                            name: (point.payload?.name as string) || "",
                            label: (point.payload?.label as string) || "",
                            type: (point.payload?.type as string) || "",
                            metadata: point.payload as Record<string, any>,
                        });
                    }

                    offset = scrollResult.next_page_offset as number | null | undefined;
                }

                results.push(...labelResults);
            }
        } catch (e) {
            console.warn(`Warning: Failed to query entities by labels: ${e}`);
        }

        return results;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Singleton manager
// ─────────────────────────────────────────────────────────────────────────────

let _manager: QdrantToolsManager | null = null;

function getManager(): QdrantToolsManager {
    if (_manager === null) {
        _manager = new QdrantToolsManager();
    }
    return _manager;
}

// ─────────────────────────────────────────────────────────────────────────────
// LangChain tool() exports — these are what createAgent() expects
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Find canonical entity IDs from entity_registry using semantic similarity.
 * Use this to standardize entity references before building graph queries.
 */
export const getCanonicalEntities = tool(
    async (input: {
        entity_names: string;
        limit?: number;
        threshold?: number;
    }): Promise<string> => {
        const manager = getManager();
        const names = input.entity_names
            .split(",")
            .map((n) => n.trim())
            .filter((n) => n.length > 0);
        const results = await manager.getCanonicalEntities(
            names,
            input.limit ?? 5,
            input.threshold ?? 0.7
        );
        return JSON.stringify(results, null, 2);
    },
    {
        name: "get_canonical_entities",
        description:
            "Find canonical entity IDs from entity_registry using semantic similarity. " +
            "Use this to look up canonical_id and name for entities mentioned in the user query. " +
            "Returns an array of matches with canonical_id, name, score, and metadata fields.",
        schema: z.object({
            entity_names: z
                .string()
                .describe("Comma-separated entity names to look up (e.g. 'Alice, Bob')"),
            limit: z
                .number()
                .optional()
                .describe("Max results per entity name (default: 5)"),
            threshold: z
                .number()
                .optional()
                .describe("Minimum similarity score 0–1 (default: 0.7)"),
        }),
    }
);

/**
 * Find canonical predicate IDs from predicate_registry using semantic similarity.
 * Use this to standardize relationship references before building graph queries.
 */
export const getCanonicalPredicates = tool(
    async (input: {
        predicate_names: string;
        limit?: number;
        threshold?: number;
    }): Promise<string> => {
        const manager = getManager();
        const names = input.predicate_names
            .split(",")
            .map((n) => n.trim())
            .filter((n) => n.length > 0);
        const results = await manager.getCanonicalPredicates(
            names,
            input.limit ?? 5,
            input.threshold ?? 0.7
        );
        return JSON.stringify(results, null, 2);
    },
    {
        name: "get_canonical_predicates",
        description:
            "Find canonical predicate IDs from predicate_registry using semantic similarity. " +
            "Use this to look up canonical_id and name for relationships/predicates in the query. " +
            "Returns an array of matches with canonical_id, name, score, and metadata fields.",
        schema: z.object({
            predicate_names: z
                .string()
                .describe("Comma-separated predicate/relationship names to look up (e.g. 'knows, works_at')"),
            limit: z
                .number()
                .optional()
                .describe("Max results per predicate name (default: 5)"),
            threshold: z
                .number()
                .optional()
                .describe("Minimum similarity score 0–1 (default: 0.7)"),
        }),
    }
);

/**
 * Get community metadata from metadata_registry.
 * Use this to retrieve information about knowledge graph communities for filtering.
 */
export const getCommunityMetadata = tool(
    async (input: {
        community_ids?: string;
        limit?: number;
    }): Promise<string> => {
        const manager = getManager();
        const ids = (input.community_ids || "")
            .split(",")
            .map((id) => id.trim())
            .filter((id) => id.length > 0);
        const results = await manager.getCommunityMetadata(
            ids.length > 0 ? ids : undefined,
            input.limit ?? 100
        );
        return JSON.stringify(results, null, 2);
    },
    {
        name: "get_community_metadata",
        description:
            "Get community metadata from Qdrant metadata_registry. " +
            "Use this to retrieve information about knowledge graph communities. " +
            "Provide community_ids to filter, or leave empty to get all communities.",
        schema: z.object({
            community_ids: z
                .string()
                .optional()
                .describe("Comma-separated community IDs to filter by (empty returns all)"),
            limit: z
                .number()
                .optional()
                .describe("Max communities to return (default: 100)"),
        }),
    }
);

/**
 * Get all unique community IDs available in the knowledge graph.
 * Use this to discover what communities exist before filtering queries by community.
 */
export const getAllCommunityIds = tool(
    async (): Promise<string> => {
        const manager = getManager();
        const results = await manager.getAllCommunityIds();
        return JSON.stringify(results, null, 2);
    },
    {
        name: "get_all_community_ids",
        description:
            "Get the complete list of unique community IDs from Qdrant metadata_registry. " +
            "Use this to discover what communities exist in the knowledge graph before filtering queries.",
        schema: z.object({}),
    }
);

/**
 * Get labels from label_registry filtered by label group.
 * Use this to find all labels within a domain category (e.g. 'Person', 'Organization').
 */
export const getLabelsByGroup = tool(
    async (input: {
        label_group: string;
        limit?: number;
    }): Promise<string> => {
        const manager = getManager();
        const results = await manager.getLabelsByGroup(
            input.label_group,
            input.limit ?? 50
        );
        return JSON.stringify(results, null, 2);
    },
    {
        name: "get_labels_by_group",
        description:
            "Get labels from label_registry filtered by label group. " +
            "Use this when the query relates to a specific domain (e.g. 'Community', 'Person', 'Activity'). " +
            "First identify the label_group from configs/label_group_config.yaml, then call this tool.",
        schema: z.object({
            label_group: z
                .string()
                .describe("The label group to filter by (e.g. 'Person', 'Organization', 'Community')"),
            limit: z
                .number()
                .optional()
                .describe("Max labels to return (default: 50)"),
        }),
    }
);

/**
 * Get entities from entity_registry filtered by label name.
 * Use this after identifying relevant labels to find entities of those types.
 */
export const getEntitiesByLabels = tool(
    async (input: {
        label_names: string;
        limit?: number;
    }): Promise<string> => {
        const manager = getManager();
        const names = input.label_names
            .split(",")
            .map((n) => n.trim())
            .filter((n) => n.length > 0);
        const results = await manager.getEntitiesByLabels(names, input.limit ?? 50);
        return JSON.stringify(results, null, 2);
    },
    {
        name: "get_entities_by_labels",
        description:
            "Get entities from entity_registry filtered by specific label names. " +
            "Use this after get_labels_by_group to find entities classified under those labels. " +
            "Returns canonical_id, name, label, type, and metadata for each entity.",
        schema: z.object({
            label_names: z
                .string()
                .describe("Comma-separated label names to filter entities by (e.g. 'Village, Person')"),
            limit: z
                .number()
                .optional()
                .describe("Max entities to return per label (default: 50)"),
        }),
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// Export manager class for direct usage / testing
// ─────────────────────────────────────────────────────────────────────────────

export default QdrantToolsManager;