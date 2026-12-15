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
import { QdrantClient } from "@qdrant/js-client-rest";
import { getEmbeddingClient, fetchSecret } from "@utils/model-setup";

// Static imports — esbuild inlines these, no filesystem path issues in Lambda
import entityRegistrySpec from "../../registry-info/entity_registry.json";
import predicateRegistrySpec from "../../registry-info/predicate_registry.json";
import metadataRegistrySpec from "../../registry-info/metadata_registry.json";
import labelRegistrySpec from "../../registry-info/label_registry.json";
import evidenceRegistrySpec from "../../registry-info/evidence_registry.json";

// ─────────────────────────────────────────────────────────────────────────────
// Sparse vector helpers — must match sparse_vectors.py exactly so query-time
// token IDs are identical to index-time IDs written by triple_refiner.
// ─────────────────────────────────────────────────────────────────────────────

import { createHash } from "crypto";

/**
 * Tokenize text for sparse encoding. Covers ASCII and Thai Unicode.
 * Mirrors: sparse_vectors.py::tokenize_sparse
 */
function tokenizeSparse(text: string): string[] {
    return Array.from(text.toLowerCase().matchAll(/[\w฀-๿]+/gu), m => m[0]);
}

/**
 * Deterministic token → stable 31-bit integer ID via SHA-256.
 * Mirrors: sparse_vectors.py::token_to_id
 */
function tokenToId(token: string): number {
    const hex = createHash("sha256").update(token, "utf8").digest("hex").slice(0, 8);
    return parseInt(hex, 16) & 0x7fffffff;
}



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

interface EvidenceResult {
    id: string;
    query: string;
    score: number;
    raw_score: number;
    is_rrf: boolean;
    chunk_id: string;
    entities: string[];
    predicates: string[];
    evidence_quote: string;
    evidence_quote_en: string;
    community_id: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Manager class
// ─────────────────────────────────────────────────────────────────────────────

class QdrantToolsManager {
    qdrantUrl?: string;
    qdrantApiKey?: string;
    client: QdrantClient | null = null;
    registrySpecs: RegistrySpecs | null = null;
    private initialized: boolean = false;
    private initPromise: Promise<void> | null = null;

    constructor(qdrantUrl?: string, qdrantApiKey?: string) {
        this.qdrantUrl = qdrantUrl;
        this.qdrantApiKey = qdrantApiKey;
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

            // Fetch credentials from Secrets Manager if not provided
            const url = this.qdrantUrl || await fetchSecret("QDRANT_URL").catch(() => "");
            const apiKey = this.qdrantApiKey || await fetchSecret("QDRANT_API_KEY").catch(() => "");

            // Create client
            this.client = new QdrantClient({
                url,
                apiKey,
            });
            this.initialized = true;

        })();

        await this.initPromise;
    }

    async loadRegistrySpecs(): Promise<RegistrySpecs> {
        if (this.registrySpecs) return this.registrySpecs;

        const specs: RegistrySpecs = {};
        const entries: [string, any][] = [
            ["entity_registry", entityRegistrySpec],
            ["predicate_registry", predicateRegistrySpec],
            ["metadata_registry", metadataRegistrySpec],
            ["label_registry", labelRegistrySpec],
            ["evidence_registry", evidenceRegistrySpec],
        ];

        for (const [key, data] of entries) {
            const vectorNames = [
                data.vector_name,
                data.vector_name_en,
                data.vector_name_th,
            ].filter((v): v is string => typeof v === "string");

            specs[key] = {
                collectionName: data.collection_name,
                vectorNames,
            };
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
     * Get evidence embeddings using text-embedding-3-large at higher dimensions.
     */
    async getEvidenceEmbeddings(texts: string[]): Promise<number[][]> {
        try {
            const client = await getEmbeddingClient();
            const safeTexts = texts.map(t => t.trim() || " ");
            const response = await client.embeddings.create({
                model: process.env.EVIDENCE_EMBEDDING_MODEL || "text-embedding-3-large",
                input: safeTexts,
                dimensions: parseInt(process.env.EVIDENCE_VECTOR_DIM || "3072"),
            });
            return response.data.map((item: any) => item.embedding);
        } catch (e) {
            console.warn(`Warning: Failed to get evidence embeddings: ${e}`);
            return texts.map(() => Array.from({ length: 3072 }, () => 0));
        }
    }

    /**
     * Parallel canonical ID lookup shared by entity and predicate methods.
     *
     * Submits all (name, embedding, vector_name) Qdrant queries concurrently,
     * then deduplicates per (query_name, canonical_id) keeping the best score.
     */
    private async queryRegistryParallel(
        registryKey: string,
        names: string[],
        limit: number,
        threshold: number,
        embeddings: number[][]
    ): Promise<QueryResult[]> {
        await this.ensureInitialized();
        const specs = await this.loadRegistrySpecs();
        const spec = specs[registryKey];
        if (!spec) {
            console.warn(`Warning: ${registryKey} spec not found`);
            return [];
        }
        const collection = spec.collectionName;
        const populated = spec.vectorNames.filter(v => v.endsWith("_en") || v.endsWith("_th"));

        // Build all (name, embedding, vectorName) tasks upfront
        interface QueryTask {
            name: string;
            embedding: number[];
            vectorName: string;
        }
        const tasks: QueryTask[] = [];
        for (let i = 0; i < names.length; i++) {
            for (const vectorName of populated) {
                tasks.push({ name: names[i], embedding: embeddings[i], vectorName });
            }
        }

        // Run all queries concurrently
        const taskResults = await Promise.all(
            tasks.map(async (task) => {
                try {
                    const searchResults = await this.client!.query(collection, {
                        query: task.embedding,
                        using: task.vectorName,
                        limit,
                        with_payload: true,
                    });
                    return (searchResults.points || [])
                        .filter((point: any) => point.score >= threshold)
                        .map((point: any) => ({ point, queryName: task.name }));
                } catch (e) {
                    console.warn(`Warning: Failed to query ${registryKey} '${task.name}' via ${task.vectorName}: ${e}`);
                    return [];
                }
            })
        );

        // Flatten and deduplicate by (queryName, canonicalId) keeping best score
        const best: Record<string, { score: number; point: any }> = {};
        for (const hits of taskResults) {
            for (const { point, queryName } of hits) {
                const cid = point.payload?.canonical_id || String(point.id);
                const key = `${queryName}::${cid}`;
                if (!(key in best) || point.score > best[key].score) {
                    best[key] = { score: point.score, point };
                }
            }
        }

        const results: QueryResult[] = [];
        for (const [key, { score, point }] of Object.entries(best)) {
            const queryName = key.split("::")[0];
            results.push({
                query: queryName,
                canonical_id: point.payload?.canonical_id || String(point.id),
                name: point.payload?.name || "",
                score,
                metadata: point.payload || {},
            });
        }
        return results;
    }

    /**
     * Get canonical entity IDs from entity_registry.
     * Queries all (entity × vector_name) combinations concurrently.
     */
    async getCanonicalEntities(
        entityNames: string[],
        limit: number = 5,
        threshold: number = 0.7
    ): Promise<QueryResult[]> {
        if (!entityNames.length) return [];
        const embeddings = await this.getEmbeddings(entityNames);
        return this.queryRegistryParallel("entity_registry", entityNames, limit, threshold, embeddings);
    }

    /**
     * Get canonical predicate IDs from predicate_registry.
     * Queries all (predicate × vector_name) combinations concurrently.
     */
    async getCanonicalPredicates(
        predicateNames: string[],
        limit: number = 5,
        threshold: number = 0.7
    ): Promise<QueryResult[]> {
        if (!predicateNames.length) return [];
        const embeddings = await this.getEmbeddings(predicateNames);
        return this.queryRegistryParallel("predicate_registry", predicateNames, limit, threshold, embeddings);
    }

    /**
     * Search evidence registry with hybrid dense + sparse (RRF fusion).
     *
     * Language variants (_en, _th) are queried concurrently for each query text.
     * Each language issues a hybrid prefetch (dense + sparse) fused via RRF.
     * Falls back to dense-only if sparse vectors are unavailable.
     * Deduplicates across languages by point ID (keeps best score).
     *
     * Every result's `score` is always a relevance value on a comparable
     * [0, 1] scale, regardless of which retrieval path produced it: dense-
     * only results keep their real cosine similarity; RRF results are
     * min-max normalized against that query's own RRF result set (RRF's
     * raw score is rank-based, not a similarity, and the two are not
     * comparable or combinable without this normalization — see the
     * normalization comment below). `raw_score` (the original, unnormalized
     * Qdrant score) and `is_rrf` are included for debugging/audit only and
     * should not be used for ranking math.
     */
    async searchEvidence(
        queryTexts: string[],
        limit: number = 5,
        threshold: number = 0.7,
        communityIds?: string[],
        /** Precomputed query embeddings (one per queryText), to embed once for many filtered searches. */
        precomputedEmbeddings?: number[][]
    ): Promise<EvidenceResult[]> {
        await this.ensureInitialized();
        if (!queryTexts.length) return [];

        // Optional community scope, applied INSIDE the vector search (and
        // each hybrid prefetch) rather than after it — so a question about
        // one village gets the top `limit` passages from that village,
        // instead of the global top `limit` with most of them later thrown
        // away by the preprocessor's community gate.
        const communityFilter = communityIds && communityIds.length
            ? { must: [{ key: "community_id", match: { any: communityIds } }] }
            : undefined;

        const specs = await this.loadRegistrySpecs();
        const spec = specs["evidence_registry"];
        if (!spec) {
            console.warn("Warning: evidence_registry spec not found");
            return [];
        }
        const collection = spec.collectionName;
        const populated = spec.vectorNames.filter(v => v.endsWith("_en") || v.endsWith("_th"));

        // Load sparse vector names from the evidence registry spec JSON.
        // Expected keys: sparse_vector_name_en, sparse_vector_name_th.
        const rawSpec = (evidenceRegistrySpec as any);
        const sparseMap: Record<string, string> = {};
        if (rawSpec.sparse_vector_name_en) sparseMap["_en"] = rawSpec.sparse_vector_name_en;
        if (rawSpec.sparse_vector_name_th) sparseMap["_th"] = rawSpec.sparse_vector_name_th;

        const embeddings = precomputedEmbeddings && precomputedEmbeddings.length === queryTexts.length
            ? precomputedEmbeddings
            : await this.getEvidenceEmbeddings(queryTexts);

        // Build all (queryText, embedding, denseName) tasks
        interface SearchTask {
            queryText: string;
            embedding: number[];
            denseName: string;
        }
        const tasks: SearchTask[] = [];
        for (let i = 0; i < queryTexts.length; i++) {
            for (const denseName of populated) {
                tasks.push({ queryText: queryTexts[i], embedding: embeddings[i], denseName });
            }
        }

        // Run all language searches concurrently
        const taskResults = await Promise.all(
            tasks.map(async (task) => {
                const suffix = task.denseName.endsWith("_en") ? "_en" : "_th";
                const sparseName = sparseMap[suffix] ?? "";

                // ── Attempt 1: Hybrid dense + sparse → RRF fusion ────────────
                // Mirrors Python's _search_language: hybrid is tried first;
                // any exception falls through to the dense-only retry below
                // rather than being swallowed and returning null for the task.
                if (sparseName) {
                    try {
                        // SHA-256 token IDs are deterministic across processes,
                        // so the query sparse vector aligns with stored vectors
                        // without any shared vocab coordination.
                        const queryTokens = tokenizeSparse(task.queryText);
                        const tf: Record<number, number> = {};
                        for (const tok of queryTokens) {
                            const id = tokenToId(tok);
                            tf[id] = (tf[id] ?? 0) + 1;
                        }
                        const sparseIndices = Object.keys(tf).map(Number);
                        const sparseValues  = sparseIndices.map(id => tf[id]);

                        const prefetch: any[] = [
                            {
                                query: task.embedding,
                                using: task.denseName,
                                limit: limit * 4,
                                ...(communityFilter ? { filter: communityFilter } : {}),
                            },
                        ];
                        if (sparseIndices.length > 0) {
                            prefetch.push({
                                query: { indices: sparseIndices, values: sparseValues },
                                using: sparseName,
                                limit: limit * 4,
                                ...(communityFilter ? { filter: communityFilter } : {}),
                            });
                        }
                        const searchResults = await this.client!.query(collection, {
                            prefetch,
                            query: { fusion: "rrf" },
                            limit,
                            with_payload: true,
                            ...(communityFilter ? { filter: communityFilter } : {}),
                        });
                        // RRF fusion scores are rank-based (typically 0.01–0.03),
                        // not cosine similarities — skip threshold filtering so
                        // the caller's `limit` controls result count, not an
                        // arbitrary score floor that would drop nearly everything.
                        return { queryText: task.queryText, points: searchResults.points || [], isRrf: true };
                    } catch (hybridError) {
                        // Hybrid failed (e.g. sparse index unavailable, network hiccup).
                        // Fall through to dense-only retry — do NOT return null here.
                        console.warn(
                            `[Evidence] Hybrid search failed for '${task.queryText}' ` +
                            `(${task.denseName}), retrying dense-only: ${hybridError}`
                        );
                    }
                }

                // ── Attempt 2: Dense-only ─────────────────────────────────────
                // Reached when (a) no sparse name is configured, or
                // (b) the hybrid attempt above threw an exception.
                try {
                    const searchResults = await this.client!.query(collection, {
                        query: task.embedding,
                        using: task.denseName,
                        limit,
                        with_payload: true,
                        ...(communityFilter ? { filter: communityFilter } : {}),
                    });
                    return { queryText: task.queryText, points: searchResults.points || [], isRrf: false };
                } catch (denseError) {
                    console.warn(
                        `Warning: Evidence search failed for '${task.queryText}' ` +
                        `(${task.denseName}): ${denseError}`
                    );
                    return null;
                }
            })
        );

        // Deduplicate across languages per query text (keep best score per point).
        // RRF fusion scores are rank-based (0.01–0.03) and must NOT be filtered
        // by the caller threshold (a cosine-similarity floor). Dense-only results
        // retain threshold filtering since their scores are cosine similarities.
        const resultsMap: Record<string, {
            seen: Record<string, number>;
            pointsById: Record<string, any>;
            isRrfById: Record<string, boolean>;
        }> = {};
        for (const result of taskResults) {
            if (!result) continue;
            const { queryText, points, isRrf } = result;
            if (!resultsMap[queryText]) {
                resultsMap[queryText] = { seen: {}, pointsById: {}, isRrfById: {} };
            }
            const entry = resultsMap[queryText];
            for (const point of points) {
                // Skip threshold check for RRF results — their scores are not comparable
                // to cosine similarity; a 0.2 floor would drop nearly everything.
                if (!isRrf && point.score < threshold) continue;
                const pid = String(point.id);
                if (!(pid in entry.seen) || point.score > entry.seen[pid]) {
                    entry.seen[pid] = point.score;
                    entry.pointsById[pid] = point;
                    entry.isRrfById[pid] = isRrf;
                }
            }
        }

        const results: EvidenceResult[] = [];
        for (const [queryText, entry] of Object.entries(resultsMap)) {
            // RRF fusion scores (Σ 1/(k + rank), Qdrant's default k=60) are
            // bounded by rank position, not by how similar a result actually
            // is to the query — comparing or combining them directly with a
            // dense-only cosine similarity (as any downstream consumer
            // naturally would, since both are just floats called "score")
            // silently produces meaningless rankings. Min-max normalize RRF
            // scores within this query's own RRF result set — the
            // top-ranked result becomes 1.0, the lowest becomes 0.0 — so
            // every score returned by this function is on a comparable
            // [0, 1] relevance scale regardless of which retrieval path
            // produced it. Dense-only scores are left untouched; they're
            // already a real similarity on that scale.
            const rrfPids = Object.keys(entry.isRrfById).filter(pid => entry.isRrfById[pid]);
            const normalizedScore: Record<string, number> = {};
            if (rrfPids.length > 0) {
                const rrfScores = rrfPids.map(pid => entry.seen[pid]);
                const lo = Math.min(...rrfScores);
                const hi = Math.max(...rrfScores);
                const span = hi - lo;
                for (const pid of rrfPids) {
                    normalizedScore[pid] = span > 0 ? (entry.seen[pid] - lo) / span : 1.0;
                }
            }

            for (const point of Object.values(entry.pointsById)) {
                const pid = String(point.id);
                // chunk_id resolution order (mirrors qdrant_tools.py::search_evidence
                // exactly):
                // 1. an explicit chunk/source reference in the payload, if the
                //    ingestion pipeline has been updated to store one (e.g. an
                //    S3 key or document ref) — this is the long-term correct field
                // 2. fall back to the Qdrant point ID itself, which is stable
                //    and already unique per evidence record even though it
                //    carries no inherent ordering for "surrounding" chunks
                const chunkId =
                    point.payload?.chunk_id ??
                    point.payload?.source_id ??
                    point.payload?.source_ref ??
                    pid;
                const isRrf = entry.isRrfById[pid] ?? false;
                results.push({
                    id: pid,
                    query: queryText,
                    // Always a comparable [0, 1] relevance value regardless
                    // of retrieval path — see normalization above.
                    score: isRrf ? normalizedScore[pid] : point.score,
                    // Original, unnormalized Qdrant score — informational
                    // only, never used in ranking math (its scale depends
                    // on is_rrf).
                    raw_score: point.score,
                    is_rrf: isRrf,
                    chunk_id: chunkId,
                    entities: point.payload?.entities || [],
                    predicates: point.payload?.predicates || [],
                    evidence_quote: point.payload?.evidence_quote || "",
                    evidence_quote_en: point.payload?.evidence_quote_en || "",
                    community_id: point.payload?.community_id || null,
                });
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
     * Scroll ALL points from metadata_registry and return their raw payloads,
     * unfiltered and unwrapped (no community_id/metadata nesting).
     *
     * Used by the preprocessor's LLM-based community resolution step: every
     * community metadata record is fetched in one pass and handed to the LLM,
     * which decides which ones are relevant to the user's query. This avoids
     * embedding-based search entirely — metadata_registry vectors are not
     * text embeddings and cannot be used for semantic similarity against a
     * free-form query.
     *
     * Mirrors qdrant_tools.py::get_all_community_metadata exactly — same
     * unfiltered full-scroll, same flat-payload return shape (each payload
     * contains at minimum `unique_id`, the community identifier used as the
     * filter key throughout the pipeline). Deliberately distinct from
     * getCommunityMetadata above, which wraps each result in a
     * {community_id, metadata} shape and supports ID-filtered scrolling —
     * this method exists for the "fetch everything, let the LLM filter"
     * use case specifically.
     */
    async getAllCommunityMetadata(): Promise<Record<string, any>[]> {
        await this.ensureInitialized();
        try {
            const specs = await this.loadRegistrySpecs();
            const spec = specs["metadata_registry"];
            if (!spec) {
                console.warn("Warning: metadata_registry spec not found");
                return [];
            }

            const results: Record<string, any>[] = [];
            let offset: number | null | undefined = 0;

            while (offset !== null && offset !== undefined) {
                const scrollResult = await this.client!.scroll(spec.collectionName, {
                    limit: 100,
                    offset: offset || null,
                    with_payload: true,
                    with_vector: false,
                });

                for (const point of scrollResult.points || []) {
                    if (point.payload) results.push(point.payload as Record<string, any>);
                }

                offset = scrollResult.next_page_offset as number | null | undefined;
            }

            return results;
        } catch (e) {
            console.warn(`Warning: Failed to scroll metadata_registry: ${e}`);
            return [];
        }
    }

    /**
     * Fetch canonical records directly by canonical_id payload filter —
     * shared implementation for getEntitiesByCanonicalIds/
     * getPredicatesByCanonicalIds.
     *
     * This is a SEPARATE action from getCanonicalEntities/getCanonicalPredicates:
     * those two embed a RAW name and vector-search the registry, landing on
     * whichever canonical point is closest — the raw name itself is never
     * guaranteed to be the same string as the canonical record's own name.
     * This method instead takes the canonical_id values that search already
     * produced and fetches those exact canonical records by ID, so the caller
     * can hold both forms side by side: the raw surface form (from the
     * name-search call) and the canonical record fetched here directly —
     * together giving an explicit raw -> (linked) -> canonical mapping rather
     * than assuming the name-search payload's "name" field alone is sufficient.
     *
     * No embedding call — this is a payload filter (canonical_id is an
     * indexed keyword field on every entity_registry/predicate_registry
     * point), not a vector search. Mirrors qdrant_tools.py::_get_by_canonical_ids.
     *
     * Missing IDs are simply absent from the result (not an error) — callers
     * should check which IDs they asked for vs. which came back.
     */
    private async getByCanonicalIds(
        registryKey: string,
        canonicalIds: string[]
    ): Promise<{ canonical_id: string; name: string; metadata: Record<string, any> }[]> {
        if (!canonicalIds.length) return [];
        await this.ensureInitialized();

        const specs = await this.loadRegistrySpecs();
        const spec = specs[registryKey];
        if (!spec) {
            console.warn(`Warning: ${registryKey} spec not found`);
            return [];
        }

        try {
            const scrollResult = await this.client!.scroll(spec.collectionName, {
                filter: {
                    must: [{ key: "canonical_id", match: { any: canonicalIds } }],
                },
                limit: canonicalIds.length,
                with_payload: true,
            });

            return (scrollResult.points || []).map((point: any) => {
                const payload = point.payload || {};
                return {
                    canonical_id: payload.canonical_id || "",
                    name: payload.name || "",
                    // name_en: English translation of the canonical name,
                    // if the registry payload actually has one — read
                    // defensively (falls back to "" rather than
                    // duplicating `name`) since whether this field exists
                    // depends on the live Qdrant schema, not something
                    // verifiable from this codebase alone. Threaded
                    // through to preprocessor.ts's CanonicalDetail and
                    // from there into aggregator.ts's canonical link
                    // lines (see canonicalLinkLines), which render
                    // "raw [raw_en] -> (linked) -> canonical [canonical_en]"
                    // when translations are present.
                    name_en: payload.name_en || "",
                    metadata: payload,
                };
            });
        } catch (e) {
            console.warn(`Warning: getByCanonicalIds filter failed on ${registryKey}: ${e}`);
            return [];
        }
    }

    /**
     * Fetch canonical entity records directly by canonical_id.
     *
     * This is the second of the two lookups the preprocessor needs for
     * raw -> canonical linkage: getCanonicalEntities (name search) gives you
     * the canonical_id a raw name resolved to; this method fetches that
     * canonical entity's own record (its actual canonical name, which can
     * differ in wording from the raw surface form even though they're
     * semantically close).
     */
    async getEntitiesByCanonicalIds(
        canonicalIds: string[]
    ): Promise<{ canonical_id: string; name: string; metadata: Record<string, any> }[]> {
        return this.getByCanonicalIds("entity_registry", canonicalIds);
    }

    /**
     * Fetch canonical predicate records directly by canonical_id.
     *
     * Same purpose as getEntitiesByCanonicalIds, for predicates — these are
     * the canonical relationship types Neo4j edges use, which can differ in
     * wording from the raw extracted predicate phrase.
     */
    async getPredicatesByCanonicalIds(
        canonicalIds: string[]
    ): Promise<{ canonical_id: string; name: string; metadata: Record<string, any> }[]> {
        return this.getByCanonicalIds("predicate_registry", canonicalIds);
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

/**
 * Search evidence registry for quotes matching the query.
 * Use this to find source evidence and their associated entities and predicates.
 * Hybrid dense + sparse search (RRF fusion) for best keyword + semantic recall.
 */
export const searchEvidence = tool(
    async (input: {
        query_texts: string;
        limit?: number;
        threshold?: number;
    }): Promise<string> => {
        const manager = getManager();
        const queries = input.query_texts
            .split(",")
            .map((q) => q.trim())
            .filter((q) => q.length > 0);
        const results = await manager.searchEvidence(
            queries,
            input.limit ?? 5,
            input.threshold ?? 0.7
        );
        return JSON.stringify(results, null, 2);
    },
    {
        name: "search_evidence",
        description:
            "Search the evidence registry for source quotes matching the query. " +
            "Returns evidence records with entities, predicates, evidence_quote, " +
            "evidence_quote_en, and community_id. " +
            "Uses hybrid dense + sparse search for best recall on both semantic " +
            "and keyword matches (e.g. village numbers, issue types).",
        schema: z.object({
            query_texts: z
                .string()
                .describe("Comma-separated query strings to search for evidence"),
            limit: z
                .number()
                .optional()
                .describe("Max results per query (default: 5)"),
            threshold: z
                .number()
                .optional()
                .describe("Minimum similarity score 0–1 (default: 0.7)"),
        }),
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// Export manager class and singleton accessor for direct usage / testing
// ─────────────────────────────────────────────────────────────────────────────

export { getManager };
export type { EvidenceResult };
export default QdrantToolsManager;