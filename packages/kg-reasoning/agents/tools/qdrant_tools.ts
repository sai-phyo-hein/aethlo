import path from "path";
import { promises as fs } from "fs";
import { QdrantClient } from "@qdrant/js-client-rest";
import { getEmbeddingClient } from "@utils/model-setup";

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

class QdrantToolsManager {
    qdrantUrl: string;
    qdrantApiKey: string;
    registryInfoDir: string;
    client: QdrantClient;
    _registrySpecs: RegistrySpecs | null = null; // Cache for registry specifications

    constructor(qdrantUrl?: string, qdrantApiKey?: string) {
        this.qdrantUrl = qdrantUrl || process.env.QDRANT_URL || "";
        this.qdrantApiKey = qdrantApiKey || process.env.QDRANT_API_KEY || "";

        // Initialize Qdrant client
        this.client = new QdrantClient({
            url: this.qdrantUrl,
            apiKey: this.qdrantApiKey,
        });

        // Compute project root five levels up from this file and point to `registry_info`
        this.registryInfoDir = path.join(__dirname, "..", "..", "..", "..", "..", "registry_info");
    }

    async _loadRegistrySpecs(): Promise<RegistrySpecs> {
        if (this._registrySpecs) return this._registrySpecs;
        
        const specs: RegistrySpecs = {};
        const registryKeys = ["entity_registry", "predicate_registry", "metadata_registry", "label_registry"];
        
        for (const registryKey of registryKeys) {
            try {
                const specFile = path.join(this.registryInfoDir, `${registryKey}.json`);
                const txt = await fs.readFile(specFile, 'utf8');
                const data = JSON.parse(txt);
                
                // Collect available vector names from the data object
                const vectorNames = [
                    data.vector_name,
                    data.vector_name_en,
                    data.vector_name_th
                ].filter((v): v is string => typeof v === 'string');
                
                specs[registryKey] = {
                    collectionName: data.collection_name,
                    vectorNames: vectorNames
                };
            } catch (err) {
                // ignore file read/parse errors for missing registries
            }
        }
        
        this._registrySpecs = specs;
        return specs;
    }

    /**
     * Get embeddings for texts using the configured EMBEDDING_PROVIDER.
     */
    async _getEmbeddings(texts: string[]): Promise<number[][]> {
        try {
            const client = await getEmbeddingClient();
            const response = await client.embeddings.create({
                model: process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small",
                input: texts,
            });
            return response.data.map((item: any) => item.embedding);
        } catch (e) {
            console.warn(`Warning: Failed to get embeddings: ${e}`);
            // Return random embeddings as fallback (1536 dimensions to match OpenAI's text-embedding-3-small)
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
        if (!entityNames.length) {
            return [];
        }

        const results: QueryResult[] = [];

        // Get embeddings for all entities
        const embeddings = await this._getEmbeddings(entityNames);

        const specs = await this._loadRegistrySpecs();
        const spec = specs["entity_registry"];

        if (!spec) {
            console.warn("Warning: entity_registry spec not found");
            return [];
        }

        for (let i = 0; i < entityNames.length; i++) {
            const entityName = entityNames[i];
            const embedding = embeddings[i];

            try {
                const seen: Record<string, number> = {}; // canonical_id -> best score
                const pointsById: Record<string, any> = {};

                for (const vectorName of spec.vectorNames) {
                    const searchResults = await this.client.query(spec.collectionName, {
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
        if (!predicateNames.length) {
            return [];
        }

        const results: QueryResult[] = [];

        // Get embeddings for all predicates
        const embeddings = await this._getEmbeddings(predicateNames);

        const specs = await this._loadRegistrySpecs();
        const spec = specs["predicate_registry"];

        if (!spec) {
            console.warn("Warning: predicate_registry spec not found");
            return [];
        }

        for (let i = 0; i < predicateNames.length; i++) {
            const predicateName = predicateNames[i];
            const embedding = embeddings[i];

            try {
                const seen: Record<string, number> = {}; // canonical_id -> best score
                const pointsById: Record<string, any> = {};

                for (const vectorName of spec.vectorNames) {
                    const searchResults = await this.client.query(spec.collectionName, {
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
        try {
            const specs = await this._loadRegistrySpecs();
            const spec = specs["metadata_registry"];

            if (!spec) {
                console.warn("Warning: metadata_registry spec not found");
                return [];
            }

            const results: CommunityMetadataResult[] = [];
            let offset: number | null | undefined = 0;

            if (communityIds && communityIds.length > 0) {
                while (offset !== null && offset !== undefined) {
                    const scrollResult = await this.client.scroll(spec.collectionName, {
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

                        if (results.length >= limit) {
                            return results;
                        }
                    }

                    offset = scrollResult.next_page_offset as number | null | undefined;
                }

                return results;
            } else {
                while (results.length < limit && offset !== null && offset !== undefined) {
                    const scrollResult = await this.client.scroll(spec.collectionName, {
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

                return results;
            }
        } catch (e) {
            console.warn(`Warning: Failed to query metadata registry: ${e}`);
            return [];
        }
    }

    /**
     * Get all unique community IDs from metadata_registry.
     */
    async getAllCommunityIds(): Promise<string[]> {
        try {
            const specs = await this._loadRegistrySpecs();
            const spec = specs["metadata_registry"];

            if (!spec) {
                console.warn("Warning: metadata_registry spec not found");
                return [];
            }

            const communityIds = new Set<string>();
            let offset: number | null | undefined = 0;

            while (offset !== null && offset !== undefined) {
                const scrollResult = await this.client.scroll(spec.collectionName, {
                    limit: 100,
                    offset: offset || null,
                    with_payload: true,
                });

                for (const point of scrollResult.points || []) {
                    const communityId = point.payload?.community_id as string;
                    if (communityId) {
                        communityIds.add(communityId);
                    }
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
        if (!labelGroup) {
            return [];
        }

        try {
            const specs = await this._loadRegistrySpecs();
            const spec = specs["label_registry"];

            if (!spec) {
                console.warn("Warning: label_registry spec not found");
                return [];
            }

            const results: LabelResult[] = [];
            let offset: number | null | undefined = 0;

            while (results.length < limit && offset !== null && offset !== undefined) {
                const scrollResult = await this.client.scroll(spec.collectionName, {
                    filter: {
                        must: [
                            {
                                key: "group",
                                match: { value: labelGroup },
                            },
                        ],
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
        if (!labelNames.length) {
            return [];
        }

        const results: EntityResult[] = [];

        try {
            const specs = await this._loadRegistrySpecs();
            const spec = specs["entity_registry"];

            if (!spec) {
                console.warn("Warning: entity_registry spec not found");
                return [];
            }

            for (const labelName of labelNames) {
                let offset: number | null | undefined = 0;
                const labelResults: EntityResult[] = [];

                while (labelResults.length < limit && offset !== null && offset !== undefined) {
                    const scrollResult = await this.client.scroll(spec.collectionName, {
                        filter: {
                            must: [
                                {
                                    key: "label",
                                    match: { value: labelName },
                                },
                            ],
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

// Global instance for tools
let _manager: QdrantToolsManager | null = null;

/**
 * Get or create global QdrantToolsManager instance.
 */
function getManager(): QdrantToolsManager {
    if (_manager === null) {
        _manager = new QdrantToolsManager();
    }
    return _manager;
}

/**
 * Get canonical entity IDs from Qdrant entity_registry.
 * 
 * Use this tool to find canonical IDs and names for entities mentioned in the user query.
 * This helps standardize entity references for graph queries.
 */
export async function getCanonicalEntities(
    entityNames: string,
    limit: number = 5,
    threshold: number = 0.7
): Promise<string> {
    const manager = getManager();
    const names = entityNames
        .split(",")
        .map((n) => n.trim())
        .filter((n) => n.length > 0);
    const results = await manager.getCanonicalEntities(names, limit, threshold);
    return JSON.stringify(results, null, 2);
}

/**
 * Get canonical predicate IDs from Qdrant predicate_registry.
 * 
 * Use this tool to find canonical IDs and names for relationships/predicates in the query.
 * This helps standardize relationship references for graph queries.
 */
export async function getCanonicalPredicates(
    predicateNames: string,
    limit: number = 5,
    threshold: number = 0.7
): Promise<string> {
    const manager = getManager();
    const names = predicateNames
        .split(",")
        .map((n) => n.trim())
        .filter((n) => n.length > 0);
    const results = await manager.getCanonicalPredicates(names, limit, threshold);
    return JSON.stringify(results, null, 2);
}

/**
 * Get community metadata from Qdrant metadata_registry.
 * 
 * Use this tool to retrieve information about knowledge graph communities.
 * Communities group related entities and can be used to filter graph queries.
 */
export async function getCommunityMetadata(
    communityIds: string = "",
    limit: number = 100
): Promise<string> {
    const manager = getManager();
    const ids = communityIds
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
    const results = await manager.getCommunityMetadata(ids.length > 0 ? ids : undefined, limit);
    return JSON.stringify(results, null, 2);
}

/**
 * Get labels from Qdrant label_registry filtered by label group.
 * 
 * Use this tool when the user query relates to a specific domain/category.
 * First identify the label_group from configs/label_group_config.yaml, then use
 * this tool to retrieve all labels in that group.
 */
export async function getLabelsByGroup(
    labelGroup: string,
    limit: number = 50
): Promise<string> {
    const manager = getManager();
    const results = await manager.getLabelsByGroup(labelGroup, limit);
    return JSON.stringify(results, null, 2);
}

/**
 * Get entities from Qdrant entity_registry filtered by label.
 * 
 * Use this tool after identifying relevant labels to find entities of those types.
 * This helps narrow down entities based on their classification.
 */
export async function getEntitiesByLabels(
    labelNames: string,
    limit: number = 50
): Promise<string> {
    const manager = getManager();
    const names = labelNames
        .split(",")
        .map((n) => n.trim())
        .filter((n) => n.length > 0);
    const results = await manager.getEntitiesByLabels(names, limit);
    return JSON.stringify(results, null, 2);
}

/**
 * Get all unique community IDs from Qdrant metadata_registry.
 * 
 * Use this tool to retrieve the complete list of available community IDs in the knowledge graph.
 * This is useful for understanding what communities exist and for filtering queries by community.
 */
export async function getAllCommunityIds(): Promise<string> {
    const manager = getManager();
    const results = await manager.getAllCommunityIds();
    return JSON.stringify(results, null, 2);
}

export default QdrantToolsManager;