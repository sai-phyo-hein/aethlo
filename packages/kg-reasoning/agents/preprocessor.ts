/**
 * PreProcessor agent for multi-agent reasoning system.
 *
 * TS port of preprocessor.py — runs a deterministic pipeline before the
 * orchestrator, in this exact order:
 * 1. Query expansion (fast LLM) — usually already done upstream by the
 *    workflow's expand+route / classify+expand step
 * 2. Community resolution from the (cached) metadata_registry by string
 *    matching village_name / location_moo / subdistrict / district /
 *    province — see location-resolver.ts. No LLM call unless the query
 *    names a place that matches nothing; then the old LLM resolver runs.
 * 3. Evidence search, filtered in Qdrant to the resolved community_ids
 * 4. HARD FILTER: drop every evidence point whose community_id is not in
 *    the resolved set, BEFORE any further LLM call sees it
 *    — FAST ROUTE stops here: rank/cap chunks, fetch S3 text, return
 *      (no Stage A/B, no canonical lookup; see run())
 * 5. Source structuring (indexed entity/predicate lists per surviving
 *    evidence point, grouped by community_id)
 * 6. Stage A — LLM filters evidence points using BOTH the quote text AND
 *    the community_id together (not quote alone)
 * 7. Stage B — LLM filters entities/predicates from the surviving
 *    evidence, again scoped per-community-group, against query +
 *    community_id
 * 8. Canonical ID lookup (raw entity/predicate names -> canonical_id,
 *    preserving the raw->canonical linkage) — runs in parallel with step 9
 * 9. S3 chunk fetch: for every surviving evidence point's (community_id,
 *    chunk_id), fetch the actual source chunk text from S3 — NOT Qdrant
 * 10. Assemble output with query type classification
 *
 * WHY COMMUNITY RESOLUTION HAPPENS BEFORE ANY EVIDENCE FILTERING:
 * Community metadata and evidence are two unrelated Qdrant collections,
 * fetched concurrently so neither blocks the other. Once both are back,
 * community_id becomes a HARD gate: evidence from communities the LLM
 * didn't resolve as relevant is dropped entirely before Stage A ever sees
 * it. This is different from "tag and let the LLM weigh it" — a
 * community-scoped question (e.g. "What happens in หมู่ 2?") should never
 * let a topically-similar passage from หมู่ 5 leak through just because
 * its text looked relevant in isolation.
 *
 * WHY TWO LLM CALLS INSTEAD OF ONE (Stage A / Stage B):
 * Stage A (evidence selection) decides relevance per PASSAGE using quote
 * text + community_id. Stage B (entity/predicate filtering) only runs over
 * passages Stage A already kept, and decides relevance per
 * ENTITY/PREDICATE INDEX using explicit criteria plus the same
 * community_id signal, grouped by community so the model never has to
 * cross-reason between unrelated villages in a single judgment.
 *
 * WHY S3, NOT QDRANT, FOR CHUNK TEXT:
 * Qdrant's evidence_registry only stores a short evidence_quote excerpt —
 * the sentence the entity/predicate was extracted from, not the full
 * source chunk. The actual chunk file lives in S3, keyed by the SAME
 * community_id and chunk_id that the surviving evidence points already
 * carry. This step reads it directly via chunk-tools.fetchS3Chunks — no
 * LLM, no extra Qdrant call.
 */

import { coverageCommunityIds, coverageMaxCommunities, ensureSourceFloor, mapLimit, mergeEvidence } from "./coverage";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";

import { getReasoningLLM } from "../utils/model-setup";
import { getManager } from "./tools/qdrant-tools";
import { fetchS3Chunks, ChunkRef } from "./tools/chunk-tools";
import {
    QUERY_EXPANSION_SYSTEM_PROMPT,
    SOURCE_SELECTION_SYSTEM_PROMPT,
    ENTITY_PREDICATE_FILTER_SYSTEM_PROMPT,
    COMMUNITY_FILTER_SYSTEM_PROMPT,
} from "../prompts/preprocessor-prompts";
import {
    toCommunityLocations,
    resolveLocations,
    formatCommunityLabel,
} from "./location-resolver";

// ---------------------------------------------------------------------------
// metadata_registry cache
// ---------------------------------------------------------------------------
// The registry is a handful of hand-maintained records that change rarely,
// but it was scrolled from Qdrant on every request. Cache it per warm Lambda
// container so the router prompt and the location resolver can read it for
// free. A failed/empty fetch is never cached.
const METADATA_CACHE_TTL_MS = Number(process.env.METADATA_CACHE_TTL_MS || 10 * 60 * 1000);
let metadataCache: { at: number; data: Record<string, any>[] } | null = null;
let metadataInFlight: Promise<Record<string, any>[]> | null = null;

export async function getCommunityMetadataCached(): Promise<Record<string, any>[]> {
    if (metadataCache && Date.now() - metadataCache.at < METADATA_CACHE_TTL_MS) {
        return metadataCache.data;
    }
    if (!metadataInFlight) {
        metadataInFlight = (async () => {
            try {
                const data: Record<string, any>[] = await getManager().getAllCommunityMetadata();
                if (data.length) metadataCache = { at: Date.now(), data };
                return data;
            } finally {
                metadataInFlight = null;
            }
        })();
    }
    return metadataInFlight;
}

/** "fast": evidence passages straight to the synthesizer. "full": graph pipeline. */
export type RetrievalRoute = "fast" | "full";

export interface PreProcessorRunOptions {
    route?: RetrievalRoute;
    /**
     * Place names the router LLM picked out of the question, already mapped
     * to registry spellings (see EXPAND_AND_ROUTE_SYSTEM_PROMPT). Used only as
     * extra text for deterministic location matching.
     */
    placeHints?: string[];
}

// ---------------------------------------------------------------------------
// Community-keyword heuristic (no LLM needed)
// ---------------------------------------------------------------------------
const COMMUNITY_KEYWORDS = /moo\s*\d|หมู่\s*\d|village|community|หมู่บ้าน|ชุมชน/i;

// Chunk-cap tokenizer — same word-tokenizer style as aggregator.ts's own
// tokenizer (kept duplicated, not imported: preprocessor.ts runs
// conceptually upstream of aggregator.ts, and importing
// "downstream-to-upstream" would be a backwards dependency for a few lines
// of regex logic, mirroring preprocessor.py's own justification for the
// same duplication).
const CHUNK_CAP_WORD_RE = /[a-zA-Z0-9ก-๙]+/gu;

function chunkCapTokenize(text: string): Set<string> {
    const matches = (text || "").toLowerCase().match(CHUNK_CAP_WORD_RE) || [];
    return new Set(matches);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CanonicalDetail {
    name: string;
    // English translation of the canonical name, when the registry
    // payload actually has one — see qdrant-tools.ts's getByCanonicalIds.
    // Empty string when absent; never fabricated or duplicated from name.
    name_en: string;
    score: number;
    raw_names: string[];
}

export interface ChunkDetail {
    score: number | null;
    community_id: string | null;
    quote: string;
}

export interface ChunkTextEntry {
    community_id: string | null;
    text: string;
    s3_key?: string;
    error?: string;
}

export interface PreProcessorOutput {
    /**
     * Communities this question must cover (a comparison, "all villages",
     * or a place that spans several communities); [] for an ordinary
     * question. See coverage.ts.
     */
    coverage_community_ids: string[];
    expanded_query: string;
    evidence_ids: string[];
    entity_ids: string[];
    predicate_ids: string[];
    community_ids: string[];
    community_labels: Record<string, string>;
    entity_details: Record<string, CanonicalDetail>;
    predicate_details: Record<string, CanonicalDetail>;
    entities_by_community: Record<string, string[]>;
    predicates_by_community: Record<string, string[]>;
    raw_entity_names: string[];
    raw_predicate_names: string[];
    chunk_ids: string[];
    chunk_details: Record<string, ChunkDetail>;
    chunk_texts: Record<string, ChunkTextEntry>;
    query_type: "pathing" | "exploration" | "community" | "general";
    needs_pathing: boolean;
    needs_community: boolean;
    /** Which retrieval route produced this output. */
    retrieval_route: RetrievalRoute;
    /** How community_ids were resolved: string match, all (no place named), or LLM. */
    community_resolution: "location_match" | "unscoped" | "llm" | "none";
}

interface SourceEntry {
    entities: string[];
    predicates: string[];
    _raw_entities: string[];
    _raw_predicates: string[];
    _community_id: string | null;
    _chunk_id: string | null;
    _score: number | null;
    _quote: string;
}

interface RestructureResult {
    entities: string[];
    predicates: string[];
    communities: string[];
    chunkIds: string[];
    chunkDetails: Record<string, ChunkDetail>;
    rawEntitiesByCommunity: Record<string, string[]>;
    rawPredicatesByCommunity: Record<string, string[]>;
}

// ---------------------------------------------------------------------------
// PreProcessor class
// ---------------------------------------------------------------------------

export class PreProcessor {
    llmProvider: string;
    llmModel: string;
    llm: any = null;
    // Separate, higher-temperature LLM used ONLY for query expansion.
    // Expansion benefits from genuinely diverse rewrites, whereas the
    // filtering/classification calls (community resolution, Stage A/B) want
    // low-temperature determinism — so expansion gets its own instance
    // rather than sharing the 0.1-temperature this.llm. getReasoningLLM
    // caches by temperature, so this and this.llm stay distinct instances.
    llmExpansion: any = null;
    qdrantManager: any = null;

    constructor(llmProvider: string, llmModel?: string) {
        this.llmProvider = llmProvider;
        this.llmModel = llmModel || process.env.PREPROCESSING_MODEL || process.env.WORKER_MODEL || "gpt-4o-mini";
    }

    private async getLLM() {
        if (!this.llm) {
            this.llm = await getReasoningLLM(this.llmProvider, this.llmModel, 0.1);
        }
        return this.llm;
    }

    private async getExpansionLLM() {
        if (!this.llmExpansion) {
            this.llmExpansion = await getReasoningLLM(this.llmProvider, this.llmModel, 0.7);
        }
        return this.llmExpansion;
    }

    private getQdrantManager() {
        if (!this.qdrantManager) {
            this.qdrantManager = getManager();
        }
        return this.qdrantManager;
    }

    // ------------------------------------------------------------------
    // Public entry point
    // ------------------------------------------------------------------

    /**
     * @param userQuery - Original user question
     * @param preExpandedQuery - Optional, already-expanded query from
     *   multi-agent-workflow.ts's classifyAndExpandNode, which now runs
     *   BEFORE the preprocessor and combines query expansion with
     *   follow-up classification in one LLM call. When provided, Step 1
     *   below is skipped entirely — there's no reason to pay for and run
     *   a second, redundant expansion call producing the same result.
     *   When omitted (e.g. a caller that hasn't gone through that
     *   pre-step), the preprocessor falls back to expanding it itself,
     *   exactly as before.
     */
    async run(
        userQuery: string,
        preExpandedQuery?: string,
        options: PreProcessorRunOptions = {}
    ): Promise<PreProcessorOutput> {
        const route: RetrievalRoute = options.route || "full";

        // Step 1 – expand (skipped if already done upstream)
        const expanded = preExpandedQuery || await this.expandQuery(userQuery);
        if (preExpandedQuery) {
            console.log(`  📝 Using pre-expanded query from classify+expand step: ${expanded.substring(0, 120)}...`);
        } else {
            console.log(`  📝 Expanded query: ${expanded.substring(0, 120)}...`);
        }

        // Step 2 – community resolution FIRST, from the cached
        // metadata_registry, by string-matching the query against
        // village_name / location_moo / subdistrict / district / province.
        // When that settles it (the common case: a named place matched, or
        // no place named at all), there is no LLM call, and the resolved ids
        // are pushed into the Qdrant evidence search as a filter. Only a
        // query that looks location-scoped but matches nothing (typo,
        // unknown place) falls back to the old LLM resolver, run in parallel
        // with an unfiltered search exactly as before.
        const allMetadata = await getCommunityMetadataCached();
        const locations = toCommunityLocations(allMetadata);
        const communityLabels = this.buildCommunityLabels(allMetadata);
        const locationResult = resolveLocations(userQuery, locations, options.placeHints || []);

        let evidence: any[];
        let resolvedCommunityIds: string[];
        let communityResolution: PreProcessorOutput["community_resolution"];

        if (locationResult.status !== "unresolved") {
            resolvedCommunityIds = locationResult.communityIds;
            communityResolution = locationResult.status === "matched" ? "location_match" : "unscoped";
            const scoped =
                locationResult.status === "matched" &&
                resolvedCommunityIds.length > 0 &&
                resolvedCommunityIds.length < locations.length;
            console.log(
                `  📍 Community resolution: ${communityResolution}` +
                (scoped ? ` (${locationResult.level}) -> ${resolvedCommunityIds.join(", ")}` : " (all communities)")
            );
            evidence = await this.searchEvidence(expanded, scoped ? resolvedCommunityIds : undefined);
            if (scoped && !evidence.length) {
                // Filtered search came back empty (e.g. the field isn't
                // filterable on this cluster) — retry unfiltered; the hard
                // filter below still applies.
                console.log("  ⚠️  Scoped evidence search empty — retrying unfiltered");
                evidence = await this.searchEvidence(expanded);
            }
        } else {
            communityResolution = allMetadata.length ? "llm" : "none";
            console.log("  📍 Place named but not matched in registry — asking LLM to resolve communities");
            [evidence, resolvedCommunityIds] = await Promise.all([
                this.searchEvidence(expanded),
                this.resolveCommunityIds(userQuery, allMetadata),
            ]);
        }

        // Step 2b – COVERAGE: a question about several or all communities
        // searches each one separately (one filtered search per community,
        // query embedded once), so every community in scope gets its own
        // best passages instead of competing for one global top 10.
        let coverageIds = coverageCommunityIds({
            query: userQuery,
            resolution: locationResult.status === "matched" ? "matched" : locationResult.status === "unscoped" ? "unscoped" : "llm",
            resolvedIds: resolvedCommunityIds,
            allIds: locations.map((l) => l.unique_id),
            evidenceCommunities: new Set(evidence.map((e: { community_id?: string | null }) => e.community_id).filter(Boolean)).size,
        });
        if (coverageIds.length > coverageMaxCommunities()) {
            console.warn(`  ⚠️  Coverage capped: ${coverageIds.length} communities in scope, searching the first ${coverageMaxCommunities()} (COVERAGE_MAX_COMMUNITIES)`);
            coverageIds = coverageIds.slice(0, coverageMaxCommunities());
        }
        if (coverageIds.length >= 2) {
            const perCommunity = await this.searchEvidencePerCommunity(expanded, coverageIds);
            const before = new Set(evidence.map((e: { community_id?: string | null }) => e.community_id)).size;
            evidence = mergeEvidence(evidence, perCommunity);
            const after = new Set(evidence.map((e: { community_id?: string | null }) => e.community_id)).size;
            console.log(`  🧭 Coverage search over ${coverageIds.length} communities: evidence now spans ${after} (was ${before})`);
        }

        if (!evidence.length) {
            return this.emptyResult(expanded, route, communityResolution);
        }

        // Step 3 – HARD FILTER: drop evidence from non-relevant communities
        // before any further LLM call sees it. resolvedCommunityIds is
        // empty only when resolution itself failed — in that case skip the
        // filter rather than dropping everything, since an empty set there
        // means "couldn't determine", not "nothing is relevant".
        if (resolvedCommunityIds.length > 0) {
            const allowed = new Set(resolvedCommunityIds);
            evidence = evidence.filter((e: any) => allowed.has(e.community_id));
            if (!evidence.length) {
                console.log("  ⚠️  No evidence left after community filtering");
                return this.emptyResult(expanded, route, communityResolution);
            }
        } else {
            console.log("  ⚠️  Community resolution returned nothing — skipping hard filter");
        }

        // Capture the Qdrant point IDs of every evidence record that survived
        // the hard community filter — these are the evidence_registry UUIDs
        // that actually backed this turn, stored as the DynamoDB `evidence`
        // column (see index.ts's persistChatTurn). Collected here, after the
        // community gate but before Stage A/B filtering, so the full set of
        // community-relevant evidence is recorded regardless of which specific
        // entities/predicates Stage B ultimately selected.
        const evidenceIds: string[] = evidence.map((e: any) => String(e.id));

        // Step 5 – structure sources, grouped by community_id
        const { sources, communityIds } = this.structureSources(evidence);

        // FAST ROUTE: the question is simple enough to answer from the
        // source passages themselves, so skip Stage A/B (two sequential LLM
        // calls) and canonical ID lookups (only the graph pipeline needs
        // them). Chunks are still ranked and capped per community by
        // embedding score + lexical overlap, then fetched from S3.
        if (route === "fast") {
            const all = this.allFromSources(sources, communityIds);
            const fastChunkIds = this.capChunksPerCommunity(all.chunkIds, all.chunkDetails, userQuery);
            const fastChunkTexts = await this.fetchS3ChunkTexts(fastChunkIds, all.chunkDetails);
            return this.buildOutput({
                userQuery,
                expandedQuery: expanded,
                evidenceIds,
                entityIds: [],
                entityDetails: {},
                predicateIds: [],
                predicateDetails: {},
                communityIds: all.communities,
                communityLabels,
                chunkIds: fastChunkIds,
                chunkDetails: all.chunkDetails,
                chunkTexts: fastChunkTexts,
                allFilteredRawEntities: all.entities,
                allFilteredRawPredicates: all.predicates,
                route,
                communityResolution,
                coverageIds,
            });
        }

        // Step 6 – Stage A: evidence-point selection using quote +
        // community_id together
        let selectedKeys: string[];
        try {
            selectedKeys = await this.selectSources(userQuery, sources);
        } catch (e) {
            // Inclusive fallback: treat every source as selected so Stage B
            // still runs over everything rather than losing all evidence.
            console.log(`  ⚠️  Source selection failed (${e}), keeping all sources`);
            selectedKeys = Object.keys(sources);
        }

        // Coverage: Stage A must not drop a whole community from a
        // comparison. Put back each dropped community's best passage.
        if (coverageIds.length >= 2) {
            const before = selectedKeys.length;
            selectedKeys = ensureSourceFloor(selectedKeys, sources);
            if (selectedKeys.length > before) {
                console.log(`  🧭 Coverage floor: re-added ${selectedKeys.length - before} passage(s) for communities Stage A dropped`);
            }
        }

        if (!selectedKeys.length) {
            console.log("  ⚠️  No sources selected as relevant");
            return this.emptyResult(expanded, route, communityResolution);
        }

        const selectedSources: Record<string, SourceEntry> = {};
        for (const key of selectedKeys) selectedSources[key] = sources[key];

        // Step 7 – Stage B: entity/predicate filtering, grouped per
        // community, scoped to selected sources only
        let restructured: RestructureResult;
        try {
            const filterResult = await this.filterEntitiesPredicates(userQuery, selectedSources);
            restructured = this.restructureByIndices(selectedSources, filterResult, communityIds);
        } catch (e) {
            // Inclusive fallback: use everything from the SELECTED sources
            // (not all sources — Stage A's selection still holds even if
            // Stage B's LLM call fails).
            console.log(`  ⚠️  Entity/predicate filter failed (${e}), using all items from selected sources`);
            restructured = this.allFromSources(selectedSources, communityIds);
        }

        const {
            entities: filteredEntities,
            predicates: filteredPredicates,
            communities: filteredCommunities,
        } = restructured;
        let chunkIds = restructured.chunkIds;
        const chunkDetails = restructured.chunkDetails;
        const rawEntitiesByCommunity = restructured.rawEntitiesByCommunity;
        const rawPredicatesByCommunity = restructured.rawPredicatesByCommunity;

        if (!filteredEntities.length && !filteredPredicates.length && !chunkIds.length) {
            console.log("  ⚠️  No entities, predicates, or chunks after filtering");
            return this.emptyResult(expanded, route, communityResolution);
        }

        // Cap chunk_ids per community BEFORE the S3 fetch — avoids wasted
        // S3 calls for chunks that would get cut later anyway, and keeps
        // downstream context size bounded regardless of how many
        // communities a query spans.
        chunkIds = this.capChunksPerCommunity(chunkIds, chunkDetails, userQuery);

        // Step 8-9 – canonical ID lookup AND S3 chunk text fetch, IN
        // PARALLEL. Canonicalization (Qdrant) and chunk text retrieval (S3)
        // touch different backends and neither depends on the other's
        // result, so there's no reason to serialize them.
        const [entityResult, predicateResult, chunkTexts] = await Promise.all([
            this.lookupEntities(filteredEntities),
            this.lookupPredicates(filteredPredicates),
            this.fetchS3ChunkTexts(chunkIds, chunkDetails),
        ]);
        const entityIds = entityResult.ids;
        const entityDetails = entityResult.details;
        const predicateIds = predicateResult.ids;
        const predicateDetails = predicateResult.details;

        // Step 9.5 – per-community canonical resolution, for comparison
        // queries (2+ communities). Reuses the SAME entityDetails/
        // predicateDetails produced above — these already carry rawNames
        // per canonical_id, so building the per-community grouping is a
        // local lookup, not a second batch of Qdrant calls.
        const entitiesByCommunity = PreProcessor.groupCanonicalIdsByCommunity(rawEntitiesByCommunity, entityDetails);
        const predicatesByCommunity = PreProcessor.groupCanonicalIdsByCommunity(rawPredicatesByCommunity, predicateDetails);

        // Step 10 – assemble output
        return this.buildOutput({
            userQuery,
            expandedQuery: expanded,
            evidenceIds,
            entityIds,
            entityDetails,
            predicateIds,
            predicateDetails,
            communityIds: filteredCommunities,
            communityLabels,
            chunkIds,
            chunkDetails,
            chunkTexts,
            entitiesByCommunity,
            predicatesByCommunity,
            // Pass the FULL raw filtered lists, not just the subset that
            // resolved to a canonical_id above threshold. A raw name can
            // fail canonical resolution yet still be exactly what's stored
            // verbatim in evidence_registry.
            allFilteredRawEntities: filteredEntities,
            allFilteredRawPredicates: filteredPredicates,
            route,
            communityResolution,
            coverageIds,
        });
    }

    // ------------------------------------------------------------------
    // Step 1 – Query Expansion
    // ------------------------------------------------------------------

    private async expandQuery(userQuery: string): Promise<string> {
        // Use the higher-temperature expansion LLM — diversity of rewrites
        // matters here, unlike the deterministic filtering calls.
        const llm = await this.getExpansionLLM();
        const messages = [
            new SystemMessage({ content: QUERY_EXPANSION_SYSTEM_PROMPT }),
            new HumanMessage({ content: userQuery }),
        ];
        const response = await llm.invoke(messages);
        return (response.content as string).trim();
    }

    // ------------------------------------------------------------------
    // Step 2 – Evidence Search
    // ------------------------------------------------------------------

    private async searchEvidence(expandedQuery: string, communityIds?: string[]): Promise<any[]> {
        const manager = this.getQdrantManager();
        return manager.searchEvidence([expandedQuery], 10, 0.2, communityIds);
    }

    /**
     * Coverage search: the best few passages of EACH community, one
     * filtered search per community, the query embedded once. A failed
     * search for one community is logged and skipped, never fatal.
     */
    private async searchEvidencePerCommunity(expandedQuery: string, communityIds: string[]) {
        const manager = this.getQdrantManager();
        const perCommunity = Number(process.env.COVERAGE_EVIDENCE_PER_COMMUNITY) || 4;
        let embeddings: number[][] | undefined;
        try {
            embeddings = await manager.getEvidenceEmbeddings([expandedQuery]);
        } catch {
            embeddings = undefined; // searchEvidence embeds on its own
        }
        const lists = await mapLimit(communityIds, 8, async (cid) => {
            try {
                return await manager.searchEvidence([expandedQuery], perCommunity, 0.2, [cid], embeddings);
            } catch (e) {
                console.warn(`  ⚠️  Coverage search failed for community ${cid}: ${e}`);
                return [];
            }
        });
        // The filter is applied inside Qdrant; keep only matching points in
        // case a cluster ignores it, so one village can't fill another's slot.
        return lists.flatMap((list, i) => list.filter((e: { community_id?: string | null }) => e.community_id === communityIds[i]));
    }

    // ------------------------------------------------------------------
    // Step 3 – Community ID Resolution
    // ------------------------------------------------------------------

    /**
     * Build community_id (unique_id) -> human-readable label from
     * metadata_registry records, so the synthesizer never has to infer
     * "Village 1" from an opaque internal ID string like หมู่-1_village-1.
     *
     * Tries several plausible field names defensively since the exact
     * metadata_registry schema beyond unique_id isn't pinned down in one
     * place — location_village/location_moo were named as examples in
     * COMMUNITY_FILTER_SYSTEM_PROMPT's own description ("descriptive
     * fields such as ... etc."), not a guaranteed complete or exact field
     * list. Falls back to the unique_id itself if no descriptive field is
     * found, so a label always exists even when metadata is sparse.
     */
    private buildCommunityLabels(allMetadata: Record<string, any>[]): Record<string, string> {
        const labels: Record<string, string> = {};

        // Preferred: the administrative fields added to the registry
        // (village_name, location_moo, subdistrict, district, province) give
        // a full, unambiguous label like "บ้านX (หมู่ 2), ต.Y, อ.Z, จ.W".
        for (const loc of toCommunityLocations(allMetadata)) {
            const label = formatCommunityLabel(loc);
            if (label !== loc.unique_id) labels[loc.unique_id] = label;
        }

        // Fallback for records without those fields: the older heuristic.
        const labelFieldCandidates = [
            "location_village", "location_moo", "village_name", "village",
            "moo", "document_title", "name", "title",
        ];

        for (const payload of allMetadata || []) {
            const uid = payload?.unique_id;
            if (!uid || labels[uid]) continue;

            const parts: string[] = [];
            for (const field of labelFieldCandidates) {
                const value = payload[field];
                if (value && !parts.includes(String(value))) {
                    parts.push(String(value));
                }
                if (parts.length >= 2) {
                    // Two descriptive fields (e.g. village + moo number) is
                    // usually enough to be unambiguous without making the
                    // label unwieldy; stop once we have that much.
                    break;
                }
            }

            labels[uid] = parts.length > 0 ? parts.join(" / ") : uid;
        }

        return labels;
    }

    /**
     * Let the LLM decide which community_ids (unique_ids) are relevant.
     *
     * Returns an empty array on any failure. The caller in run() treats an
     * empty array as "resolution failed, skip the hard filter" rather than
     * "nothing is relevant" — those are different situations and must not
     * be conflated, since the latter would wipe out all evidence.
     */
    private async resolveCommunityIds(
        userQuery: string,
        allMetadata: Record<string, any>[]
    ): Promise<string[]> {
        if (!allMetadata.length) return [];

        try {
            // Build a compact summary for the LLM: only include fields that
            // help identify the community; drop empty strings to keep the
            // prompt tight.
            const summaries = allMetadata.map((payload) => {
                const summary: Record<string, any> = {};
                for (const [k, v] of Object.entries(payload)) {
                    if (v && k !== "vector") summary[k] = v;
                }
                return summary;
            });

            const humanMsg =
                `User Query: ${userQuery}\n\n` +
                `Community Records:\n` +
                `${JSON.stringify(summaries, null, 2)}`;

            const messages = [
                new SystemMessage({ content: COMMUNITY_FILTER_SYSTEM_PROMPT }),
                new HumanMessage({ content: humanMsg }),
            ];

            const llm = await this.getLLM();
            const response = await llm.invoke(messages);
            const parsed = this.parseJsonResponse(response.content as string);
            const uniqueIds = parsed?.relevant_unique_ids;

            if (!Array.isArray(uniqueIds)) return [];

            return uniqueIds.filter((uid: any) => typeof uid === "string" && uid);
        } catch (e) {
            console.log(`  ⚠️  Community ID resolution failed (${e}), skipping restriction`);
            return [];
        }
    }

    // ------------------------------------------------------------------
    // Step 5 – Source Structuring
    // ------------------------------------------------------------------

    /**
     * Build indexed source structure and collect community IDs.
     *
     * No community filtering happens here anymore — run() already applied
     * the hard community filter (Step 4) before calling this, so every
     * evidence point handed in has already passed that gate. This method
     * just indexes what survived and records which community_ids are
     * present, in evidence order, for grouping in Stage A/B prompts.
     */
    private structureSources(
        evidence: any[]
    ): { sources: Record<string, SourceEntry>; communityIds: string[] } {
        const sources: Record<string, SourceEntry> = {};
        const communityIds: string[] = [];

        for (let i = 0; i < evidence.length; i++) {
            const point = evidence[i];
            const entities: string[] = point.entities || [];
            const predicates: string[] = point.predicates || [];
            const cid = point.community_id ?? null;
            const chunkId = point.chunk_id ?? null;

            sources[`source_${i}`] = {
                entities: entities.map((e: string, j: number) => `${j}. ${e}`),
                predicates: predicates.map((p: string, j: number) => `${j}. ${p}`),
                _raw_entities: entities,
                _raw_predicates: predicates,
                // Store community_id directly on each source so downstream
                // methods can read it without positional indexing into the
                // deduplicated communityIds list.
                _community_id: cid,
                // Store the chunk_id so a relevant source's raw text stays
                // reachable via the S3 fetch step even after entities/
                // predicates have been extracted from it.
                _chunk_id: chunkId,
                _score: point.score ?? null,
                // The actual quote text — shown to Stage A's source-selection
                // prompt alongside community_id. Prefer the English
                // translation when present since it's typically shorter and
                // the LLM reasons over it more reliably; fall back to the
                // original-language quote if no translation exists.
                _quote: point.evidence_quote_en || point.evidence_quote || "",
            };
            if (cid && !communityIds.includes(cid)) {
                communityIds.push(cid);
            }
        }

        return { sources, communityIds };
    }

    // ------------------------------------------------------------------
    // Step 6 – Stage A: Evidence Selection (numbered passages + community_id -> relevant numbers)
    // ------------------------------------------------------------------

    /**
     * Ask the LLM which evidence passages are relevant, by number, using
     * BOTH the quote text and the passage's community_id.
     *
     * Each source is shown as a numbered quote tagged with its
     * community_id — no entity/predicate lists yet, since deciding which
     * of those matter is Stage B's job and only applies to sources that
     * survive this triage.
     */
    private async selectSources(
        userQuery: string,
        sources: Record<string, SourceEntry>
    ): Promise<string[]> {
        const sourceKeys = Object.keys(sources);

        const numberedPassages = sourceKeys
            .map((key, i) => {
                const s = sources[key];
                const communityLabel = s._community_id || "unknown";
                const quote = (s._quote || "").trim() || "(no quote text)";
                return `${i}. [community_id: ${communityLabel}] ${quote}`;
            })
            .join("\n");

        const humanMsg = `User Question: ${userQuery}\n\nPassages:\n${numberedPassages}`;

        const messages = [
            new SystemMessage({ content: SOURCE_SELECTION_SYSTEM_PROMPT }),
            new HumanMessage({ content: humanMsg }),
        ];

        const llm = await this.getLLM();
        const response = await llm.invoke(messages);
        const parsed = this.parseJsonResponse(response.content as string);

        const numbers: any[] = parsed?.relevant_passage_numbers || [];
        return numbers
            .filter((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < sourceKeys.length)
            .map((n) => sourceKeys[n]);
    }

    // ------------------------------------------------------------------
    // Step 7 – Stage B: Entity/Predicate Filtering (grouped per community, scoped to selected sources)
    // ------------------------------------------------------------------

    /**
     * Ask the LLM which entity/predicate indices matter, within sources
     * that Stage A already selected as relevant — grouped by community_id
     * so the model judges each community's items together instead of one
     * flat undifferentiated list.
     */
    private async filterEntitiesPredicates(
        userQuery: string,
        selectedSources: Record<string, SourceEntry>
    ): Promise<any> {
        // Group source keys by community_id, preserving first-seen order
        // so the prompt's group ordering is stable run to run.
        const groups: Record<string, string[]> = {};
        for (const [key, val] of Object.entries(selectedSources)) {
            const cid = val._community_id || "unknown";
            if (!groups[cid]) groups[cid] = [];
            groups[cid].push(key);
        }

        const groupedPayload: Record<string, Record<string, any>> = {};
        for (const [cid, keys] of Object.entries(groups)) {
            groupedPayload[cid] = {};
            for (const key of keys) {
                groupedPayload[cid][key] = {
                    entities: selectedSources[key].entities,
                    predicates: selectedSources[key].predicates,
                };
            }
        }

        const sourcesJson = JSON.stringify(groupedPayload, null, 2);

        const humanMsg =
            `User Question: ${userQuery}\n\n` +
            `Sources (already pre-selected as relevant), grouped by community_id:\n` +
            `${sourcesJson}`;

        const messages = [
            new SystemMessage({ content: ENTITY_PREDICATE_FILTER_SYSTEM_PROMPT }),
            new HumanMessage({ content: humanMsg }),
        ];

        const llm = await this.getLLM();
        const response = await llm.invoke(messages);
        const parsed = this.parseJsonResponse(response.content as string);

        // The model echoes back source keys directly under "sources" (not
        // nested under community_id) — the community grouping is
        // presentation structure for the prompt, not a change to the
        // response schema, so flatten if the model nested its response by
        // community anyway.
        const rawSources: Record<string, any> = parsed?.sources || {};
        const flattened: Record<string, any> = {};
        for (const [key, val] of Object.entries(rawSources)) {
            if (key in selectedSources) {
                flattened[key] = val;
            } else if (
                val && typeof val === "object" &&
                Object.values(val).every((v) => v && typeof v === "object")
            ) {
                // Model nested by community_id despite instructions — unwrap
                // one level.
                for (const [innerKey, innerVal] of Object.entries(val as Record<string, any>)) {
                    if (innerKey in selectedSources) {
                        flattened[innerKey] = innerVal;
                    }
                }
            }
        }

        // Stage B's schema has no "relevant" boolean per source — every
        // source given to it already passed Stage A. restructureByIndices
        // expects that shape (carrying a "relevant" flag historically), so
        // backfill relevant=true for every source key present in the
        // response, keeping that method's interface stable without
        // re-deciding relevance here.
        for (const sourceData of Object.values(flattened)) {
            (sourceData as any).relevant = true;
        }

        return { sources: flattened };
    }

    /**
     * Extract a JSON object from LLM output — shared by both stages.
     */
    private parseJsonResponse(text: string): any {
        // Try code fence first
        const fenceMatch = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
        if (fenceMatch) {
            return JSON.parse(fenceMatch[1]);
        }

        // Bare JSON
        const start = text.indexOf("{");
        if (start !== -1) {
            let braceCount = 0;
            for (let i = start; i < text.length; i++) {
                if (text[i] === "{") braceCount++;
                else if (text[i] === "}") {
                    braceCount--;
                    if (braceCount === 0) {
                        return JSON.parse(text.substring(start, i + 1));
                    }
                }
            }
        }

        throw new Error("Could not parse LLM response as JSON");
    }

    // ------------------------------------------------------------------
    // Step 7 (cont.) – Restructure by indices
    // ------------------------------------------------------------------

    /**
     * Apply filter indices to extract actual entity/predicate names.
     *
     * chunkIds/chunkDetails cover every source the LLM marked relevant —
     * not just ones with surviving entity/predicate indices — since a
     * source can be topically relevant via its raw text even if no
     * individual entity/predicate index was selected.
     *
     * rawEntitiesByCommunity / rawPredicatesByCommunity group the SAME raw
     * names that feed the entity/predicate sets, but keyed by which
     * source's community_id they came from — an entity appearing in
     * multiple communities' evidence appears in each group. This is what
     * lets the orchestrator build per-community specs for comparison
     * queries instead of one combined query that lets one community's
     * denser results crowd out another's.
     */
    private restructureByIndices(
        sources: Record<string, SourceEntry>,
        filterResult: any,
        communityIds: string[]
    ): RestructureResult {
        const entitySet = new Set<string>();
        const predicateSet = new Set<string>();
        const survivingCommunities = new Set<string>();
        const chunkIds: string[] = [];
        const chunkDetails: Record<string, ChunkDetail> = {};
        const rawEntitiesByCommunity: Record<string, Set<string>> = {};
        const rawPredicatesByCommunity: Record<string, Set<string>> = {};

        const filterSources = filterResult?.sources || {};

        for (const [sourceKey, sourceData] of Object.entries(sources)) {
            const f = filterSources[sourceKey];
            if (!f?.relevant) continue;

            const rawEntities = sourceData._raw_entities;
            const rawPredicates = sourceData._raw_predicates;
            const cid = sourceData._community_id;

            for (const idx of f.entity_indices || []) {
                if (idx >= 0 && idx < rawEntities.length) {
                    const name = rawEntities[idx];
                    entitySet.add(name);
                    if (cid) {
                        if (!rawEntitiesByCommunity[cid]) rawEntitiesByCommunity[cid] = new Set();
                        rawEntitiesByCommunity[cid].add(name);
                    }
                }
            }

            for (const idx of f.predicate_indices || []) {
                if (idx >= 0 && idx < rawPredicates.length) {
                    const name = rawPredicates[idx];
                    predicateSet.add(name);
                    if (cid) {
                        if (!rawPredicatesByCommunity[cid]) rawPredicatesByCommunity[cid] = new Set();
                        rawPredicatesByCommunity[cid].add(name);
                    }
                }
            }

            // FIX 5: read community_id stored directly on the source dict —
            // never use positional indexing into the deduplicated
            // communityIds list, which is unrelated to source_N.
            if (cid) survivingCommunities.add(cid);

            // Carry chunk_id through for every source marked relevant,
            // regardless of whether specific entity/predicate indices were
            // also selected from it.
            const chunkId = sourceData._chunk_id;
            if (chunkId && !(chunkId in chunkDetails)) {
                chunkIds.push(chunkId);
                chunkDetails[chunkId] = {
                    score: sourceData._score,
                    community_id: cid,
                    // The evidence_quote/evidence_quote_en text this
                    // chunk_id came from — the only real query-relevant
                    // TEXT available before the S3 fetch happens, used by
                    // capChunksPerCommunity for token-overlap scoring.
                    quote: sourceData._quote || "",
                };
            }
        }

        // If no source matched, keep all communities as fallback
        let finalCommunities = Array.from(survivingCommunities).sort();
        if (finalCommunities.length === 0 && communityIds.length > 0) {
            finalCommunities = [...communityIds].sort();
        }

        const sortedSetRecord = (rec: Record<string, Set<string>>): Record<string, string[]> => {
            const out: Record<string, string[]> = {};
            for (const [cid, names] of Object.entries(rec)) out[cid] = Array.from(names).sort();
            return out;
        };

        return {
            entities: Array.from(entitySet).sort(),
            predicates: Array.from(predicateSet).sort(),
            communities: finalCommunities,
            chunkIds,
            chunkDetails,
            rawEntitiesByCommunity: sortedSetRecord(rawEntitiesByCommunity),
            rawPredicatesByCommunity: sortedSetRecord(rawPredicatesByCommunity),
        };
    }

    /**
     * Inclusive fallback: use every entity, predicate, and chunk from
     * evidence.
     */
    private allFromSources(
        sources: Record<string, SourceEntry>,
        communityIds: string[]
    ): RestructureResult {
        const entitySet = new Set<string>();
        const predicateSet = new Set<string>();
        const chunkIds: string[] = [];
        const chunkDetails: Record<string, ChunkDetail> = {};
        const rawEntitiesByCommunity: Record<string, Set<string>> = {};
        const rawPredicatesByCommunity: Record<string, Set<string>> = {};

        for (const val of Object.values(sources)) {
            val._raw_entities.forEach((e) => entitySet.add(e));
            val._raw_predicates.forEach((p) => predicateSet.add(p));
            const cid = val._community_id;
            if (cid) {
                if (!rawEntitiesByCommunity[cid]) rawEntitiesByCommunity[cid] = new Set();
                if (!rawPredicatesByCommunity[cid]) rawPredicatesByCommunity[cid] = new Set();
                val._raw_entities.forEach((e) => rawEntitiesByCommunity[cid].add(e));
                val._raw_predicates.forEach((p) => rawPredicatesByCommunity[cid].add(p));
            }
            const chunkId = val._chunk_id;
            if (chunkId && !(chunkId in chunkDetails)) {
                chunkIds.push(chunkId);
                chunkDetails[chunkId] = { score: val._score, community_id: cid, quote: val._quote || "" };
            }
        }

        const sortedSetRecord = (rec: Record<string, Set<string>>): Record<string, string[]> => {
            const out: Record<string, string[]> = {};
            for (const [cid, names] of Object.entries(rec)) out[cid] = Array.from(names).sort();
            return out;
        };

        return {
            entities: Array.from(entitySet).sort(),
            predicates: Array.from(predicateSet).sort(),
            communities: communityIds,
            chunkIds,
            chunkDetails,
            rawEntitiesByCommunity: sortedSetRecord(rawEntitiesByCommunity),
            rawPredicatesByCommunity: sortedSetRecord(rawPredicatesByCommunity),
        };
    }

    // ------------------------------------------------------------------
    // Steps 8-9 – Canonical ID Lookup
    // ------------------------------------------------------------------

    /**
     * Resolve entity names to canonical IDs via Qdrant — two distinct
     * calls.
     *
     * Call 1 (name search): embed each filtered raw entity name and
     * vector-search entity_registry. Each hit's payload carries a
     * canonical_id — this is "raw name X is linked to canonical_id Y."
     *
     * Call 2 (canonical fetch): take the canonical_ids produced by call 1
     * and fetch those exact canonical entity records directly, by
     * canonical_id payload filter — no embedding, no similarity score.
     * This is what actually establishes the canonical entity's own name
     * as the graph/Neo4j side knows it, rather than trusting call 1's
     * incidental "name" field.
     *
     * Preserves the raw->canonical linkage explicitly as raw_names: the
     * evidence_registry collection stores raw extracted entity names
     * (pre-canonicalization), never canonical_ids, on its entities[]
     * array.
     */
    private async lookupEntities(
        entityNames: string[]
    ): Promise<{ ids: string[]; details: Record<string, CanonicalDetail> }> {
        if (!entityNames.length) return { ids: [], details: {} };

        const manager = this.getQdrantManager();

        // Call 1 — name search, raw name -> canonical_id
        const searchResults = await manager.getCanonicalEntities(entityNames, 1, 0.7);

        const rawNamesByCid: Record<string, string[]> = {};
        const bestScoreByCid: Record<string, number> = {};
        for (const r of searchResults) {
            const cid = r.canonical_id || "";
            const rawName = r.query || "";
            if (!cid) continue;
            if (!rawNamesByCid[cid]) rawNamesByCid[cid] = [];
            if (rawName && !rawNamesByCid[cid].includes(rawName)) {
                // Multiple raw surface forms can resolve to the same
                // canonical entity. Keep all of them.
                rawNamesByCid[cid].push(rawName);
            }
            const score = r.score || 0;
            if (score > (bestScoreByCid[cid] ?? -1)) bestScoreByCid[cid] = score;
        }

        const canonicalIds = Object.keys(rawNamesByCid);
        if (!canonicalIds.length) return { ids: [], details: {} };

        // Call 2 — fetch the canonical entity records themselves, by ID,
        // using exactly the canonical_ids call 1 surfaced.
        const canonicalRecords = await manager.getEntitiesByCanonicalIds(canonicalIds);
        const canonicalNameByCid: Record<string, string> = {};
        const canonicalNameEnByCid: Record<string, string> = {};
        for (const rec of canonicalRecords) {
            if (rec.canonical_id) {
                canonicalNameByCid[rec.canonical_id] = rec.name || "";
                canonicalNameEnByCid[rec.canonical_id] = rec.name_en || "";
            }
        }

        const ids: string[] = [];
        const details: Record<string, CanonicalDetail> = {};
        for (const cid of canonicalIds) {
            ids.push(cid);
            details[cid] = {
                // Prefer call 2's own record; fall back to "" if call 2
                // found nothing (e.g. transient fetch failure) so we never
                // silently drop a canonical_id that call 1 already
                // confirmed exists.
                name: canonicalNameByCid[cid] ?? "",
                name_en: canonicalNameEnByCid[cid] ?? "",
                score: bestScoreByCid[cid] ?? 0,
                raw_names: rawNamesByCid[cid],
            };
        }

        return { ids, details };
    }

    /**
     * Resolve predicate names to canonical IDs via Qdrant — same two-call
     * linkage as lookupEntities. See that method's docstring.
     */
    private async lookupPredicates(
        predicateNames: string[]
    ): Promise<{ ids: string[]; details: Record<string, CanonicalDetail> }> {
        if (!predicateNames.length) return { ids: [], details: {} };

        const manager = this.getQdrantManager();

        const searchResults = await manager.getCanonicalPredicates(predicateNames, 1, 0.7);

        const rawNamesByCid: Record<string, string[]> = {};
        const bestScoreByCid: Record<string, number> = {};
        for (const r of searchResults) {
            const cid = r.canonical_id || "";
            const rawName = r.query || "";
            if (!cid) continue;
            if (!rawNamesByCid[cid]) rawNamesByCid[cid] = [];
            if (rawName && !rawNamesByCid[cid].includes(rawName)) {
                rawNamesByCid[cid].push(rawName);
            }
            const score = r.score || 0;
            if (score > (bestScoreByCid[cid] ?? -1)) bestScoreByCid[cid] = score;
        }

        const canonicalIds = Object.keys(rawNamesByCid);
        if (!canonicalIds.length) return { ids: [], details: {} };

        const canonicalRecords = await manager.getPredicatesByCanonicalIds(canonicalIds);
        const canonicalNameByCid: Record<string, string> = {};
        const canonicalNameEnByCid: Record<string, string> = {};
        for (const rec of canonicalRecords) {
            if (rec.canonical_id) {
                canonicalNameByCid[rec.canonical_id] = rec.name || "";
                canonicalNameEnByCid[rec.canonical_id] = rec.name_en || "";
            }
        }

        const ids: string[] = [];
        const details: Record<string, CanonicalDetail> = {};
        for (const cid of canonicalIds) {
            ids.push(cid);
            details[cid] = {
                name: canonicalNameByCid[cid] ?? "",
                name_en: canonicalNameEnByCid[cid] ?? "",
                score: bestScoreByCid[cid] ?? 0,
                raw_names: rawNamesByCid[cid],
            };
        }

        return { ids, details };
    }

    // ------------------------------------------------------------------
    // Step 9.5 – Per-Community Canonical Grouping (for comparison queries)
    // ------------------------------------------------------------------

    /**
     * Map each community's raw names to canonical_ids, for the
     * orchestrator's per-community spec building.
     *
     * No new Qdrant calls — this is a local lookup against `details`
     * (entityDetails/predicateDetails), which already maps canonical_id ->
     * {raw_names: [...]} from lookupEntities/lookupPredicates. Inverting
     * that mapping (raw_name -> canonical_id) once, then looking up each
     * community's raw names against it, is all that's needed.
     *
     * A canonical_id whose raw_names span multiple communities will
     * appear in each of those communities' lists — this is correct, not a
     * bug: an entity can genuinely be evidenced in more than one village's
     * source text.
     */
    private static groupCanonicalIdsByCommunity(
        rawNamesByCommunity: Record<string, string[]>,
        details: Record<string, CanonicalDetail>
    ): Record<string, string[]> {
        if (!Object.keys(rawNamesByCommunity).length || !Object.keys(details).length) return {};

        const canonicalIdByRawName: Record<string, string> = {};
        for (const [canonicalId, info] of Object.entries(details)) {
            for (const rawName of info.raw_names || []) {
                canonicalIdByRawName[rawName] = canonicalId;
            }
        }

        const result: Record<string, string[]> = {};
        for (const [cid, rawNames] of Object.entries(rawNamesByCommunity)) {
            const canonicalIds = new Set<string>();
            for (const rawName of rawNames) {
                if (rawName in canonicalIdByRawName) canonicalIds.add(canonicalIdByRawName[rawName]);
            }
            if (canonicalIds.size > 0) result[cid] = Array.from(canonicalIds).sort();
        }

        return result;
    }

    // ------------------------------------------------------------------
    // Step 9 – S3 Chunk Text Fetch
    // ------------------------------------------------------------------

    /**
     * Keep only the top-N most relevant chunk_ids per community, BEFORE
     * the S3 fetch — avoids wasted S3 calls for chunks that would get cut
     * later anyway, and keeps the aggregator's "relevant content" section
     * bounded regardless of how many communities a query spans.
     *
     * Scoring mirrors aggregator's scoring approach: token overlap between
     * the user query and the chunk's evidence_quote text (carried into
     * chunkDetails.quote), combined with the chunk's existing embedding
     * similarity score from evidence search.
     */
    private capChunksPerCommunity(
        chunkIds: string[],
        chunkDetails: Record<string, ChunkDetail>,
        userQuery: string,
        maxChunksPerCommunity: number = 5
    ): string[] {
        if (!chunkIds.length) return [];

        const queryTokens = chunkCapTokenize(userQuery);

        const combinedScore = (cid: string): number => {
            const info = chunkDetails[cid];
            const embeddingScore = info?.score ?? 0;
            let overlap = 0;
            if (queryTokens.size > 0) {
                const quoteTokens = chunkCapTokenize(info?.quote || "");
                if (quoteTokens.size > 0) {
                    let intersectionCount = 0;
                    for (const t of queryTokens) if (quoteTokens.has(t)) intersectionCount++;
                    overlap = intersectionCount / Math.max(queryTokens.size, 1);
                }
            }
            return embeddingScore + overlap;
        };

        const byCommunity: Record<string, string[]> = {};
        for (const cid of chunkIds) {
            const communityId = chunkDetails[cid]?.community_id || "unknown";
            if (!byCommunity[communityId]) byCommunity[communityId] = [];
            byCommunity[communityId].push(cid);
        }

        const capped: string[] = [];
        for (const [_communityId, idsInCommunity] of Object.entries(byCommunity)) {
            const ranked = [...idsInCommunity].sort((a, b) => combinedScore(b) - combinedScore(a));
            const kept = ranked.slice(0, maxChunksPerCommunity);
            capped.push(...kept);
        }

        return capped;
    }

    /**
     * Fetch original source chunk text from S3 for every filtered chunk.
     *
     * chunkDetails already carries {score, community_id} per chunk_id —
     * the community_id there is exactly the S3 key prefix, and chunk_id is
     * the same integer the evidence_registry payload stores in its
     * chunk_id field. No ID translation is needed — this just builds
     * (community_id, chunk_id) refs and calls chunk-tools.fetchS3Chunks
     * directly, no LLM involved.
     *
     * Chunks missing a community_id (e.g. a fallback path that produced
     * chunk_ids without details) are skipped rather than guessed at.
     *
     * NOTE on credentials: unlike preprocessor.py's equivalent (which
     * checks `"error" in fetched[0] and "community_id" not in fetched[0]`
     * for a top-level batch failure when boto3/explicit AWS keys are
     * missing), this TS version uses the Lambda execution role — there is
     * no synchronous "are credentials present" check possible before the
     * first actual S3 request, so a credentials/permissions problem
     * surfaces as a PER-REF error from chunk-tools.fetchS3Chunks instead
     * of a single upfront batch failure. That per-ref error already has
     * community_id/chunk_id set (see FetchedChunk), so the Python
     * top-level-failure branch has no TS equivalent to port — it would
     * never fire here, by construction of the credential model.
     */
    private async fetchS3ChunkTexts(
        chunkIds: string[],
        chunkDetails: Record<string, ChunkDetail>
    ): Promise<Record<string, ChunkTextEntry>> {
        if (!chunkIds.length) return {};

        const refs: ChunkRef[] = [];
        const skipped: string[] = [];
        for (const cid of chunkIds) {
            const communityId = chunkDetails[cid]?.community_id;
            if (!communityId) {
                skipped.push(cid);
                continue;
            }
            const intChunkId = Number(cid);
            if (!Number.isInteger(intChunkId)) {
                skipped.push(cid);
                continue;
            }
            refs.push({ community_id: communityId, chunk_id: intChunkId });
        }

        if (skipped.length) {
            console.log(
                `  ⚠️  Skipping S3 fetch for ${skipped.length} chunk(s) without ` +
                `a resolvable community_id/integer chunk_id`
            );
        }

        if (!refs.length) return {};

        let fetched: any[];
        try {
            fetched = await fetchS3Chunks(refs);
        } catch (e) {
            console.log(`  ⚠️  S3 chunk fetch failed entirely (${e})`);
            return {};
        }

        // fetchS3Chunks deduplicates internally by (community_id, chunk_id),
        // so its output list can be shorter than `refs` — match by key
        // rather than position to stay correct regardless of dedup.
        const byRef: Record<string, any> = {};
        for (const r of fetched) {
            if ("community_id" in r) byRef[`${r.community_id}::${r.chunk_id}`] = r;
        }

        const texts: Record<string, ChunkTextEntry> = {};
        for (const ref of refs) {
            const key = `${ref.community_id}::${ref.chunk_id}`;
            const result = byRef[key];
            if (!result) continue;
            const originalId = String(ref.chunk_id);
            texts[originalId] = {
                community_id: result.community_id ?? null,
                text: result.text || "",
                s3_key: result.s3_key,
                error: result.error,
            };
        }

        return texts;
    }

    // ------------------------------------------------------------------
    // Step 10 – Build Output
    // ------------------------------------------------------------------

    /**
     * Assemble final output with query type classification.
     *
     * raw_entity_names / raw_predicate_names are the union of:
     *   (a) every raw surface form that resolved to a canonical_id, and
     *   (b) every raw name that survived LLM filtering even if it never
     *       resolved to a canonical_id (e.g. scored below the 0.7
     *       similarity threshold).
     *
     * entityIds/entityDetails together ARE the raw->canonical linkage:
     * each canonical_id's detail dict carries raw_names — every raw
     * surface form from evidence_registry that resolved to it. This is
     * what the aggregator needs for its "raw name -> (linked) -> canonical
     * names" section.
     *
     * entitiesByCommunity / predicatesByCommunity are what let the
     * orchestrator build PER-COMMUNITY worker_specs for comparison
     * queries instead of one combined query whose shared LIMIT lets one
     * community's denser results crowd out another's.
     */
    private buildOutput(params: {
        userQuery: string;
        expandedQuery: string;
        evidenceIds?: string[];
        entityIds: string[];
        entityDetails: Record<string, CanonicalDetail>;
        predicateIds: string[];
        predicateDetails: Record<string, CanonicalDetail>;
        communityIds: string[];
        communityLabels?: Record<string, string>;
        chunkIds?: string[];
        chunkDetails?: Record<string, ChunkDetail>;
        chunkTexts?: Record<string, ChunkTextEntry>;
        entitiesByCommunity?: Record<string, string[]>;
        predicatesByCommunity?: Record<string, string[]>;
        allFilteredRawEntities?: string[];
        allFilteredRawPredicates?: string[];
        route?: RetrievalRoute;
        communityResolution?: PreProcessorOutput["community_resolution"];
        coverageIds?: string[];
    }): PreProcessorOutput {
        const { queryType, needsPathing, needsCommunity } = this.classifyQuery(
            params.userQuery,
            params.entityIds,
            params.communityIds
        );

        const rawEntityNameSet = new Set<string>(params.allFilteredRawEntities || []);
        for (const d of Object.values(params.entityDetails || {})) {
            for (const name of d.raw_names || []) rawEntityNameSet.add(name);
        }

        const rawPredicateNameSet = new Set<string>(params.allFilteredRawPredicates || []);
        for (const d of Object.values(params.predicateDetails || {})) {
            for (const name of d.raw_names || []) rawPredicateNameSet.add(name);
        }

        return {
            expanded_query: params.expandedQuery,
            evidence_ids: params.evidenceIds || [],
            entity_ids: params.entityIds,
            predicate_ids: params.predicateIds,
            community_ids: params.communityIds,
            community_labels: params.communityLabels || {},
            entity_details: params.entityDetails,
            predicate_details: params.predicateDetails,
            entities_by_community: params.entitiesByCommunity || {},
            predicates_by_community: params.predicatesByCommunity || {},
            raw_entity_names: Array.from(rawEntityNameSet).sort(),
            raw_predicate_names: Array.from(rawPredicateNameSet).sort(),
            chunk_ids: params.chunkIds || [],
            chunk_details: params.chunkDetails || {},
            chunk_texts: params.chunkTexts || {},
            query_type: queryType,
            needs_pathing: needsPathing,
            needs_community: needsCommunity,
            retrieval_route: params.route || "full",
            community_resolution: params.communityResolution || "none",
            coverage_community_ids: params.coverageIds || [],
        };
    }

    /** Classify query type using heuristics (no LLM call). */
    private classifyQuery(
        userQuery: string,
        entityIds: string[],
        communityIds: string[]
    ): { queryType: PreProcessorOutput["query_type"]; needsPathing: boolean; needsCommunity: boolean } {
        const isCommunityQuery = COMMUNITY_KEYWORDS.test(userQuery);
        const needsCommunity = isCommunityQuery && communityIds.length > 0;
        const needsPathing = entityIds.length >= 2;

        let queryType: PreProcessorOutput["query_type"];
        if (needsCommunity) {
            queryType = "community";
        } else if (needsPathing) {
            queryType = "pathing";
        } else if (entityIds.length === 1) {
            queryType = "exploration";
        } else {
            queryType = "general";
        }

        return { queryType, needsPathing, needsCommunity };
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    private emptyResult(
        expandedQuery: string = "",
        route: RetrievalRoute = "full",
        communityResolution: PreProcessorOutput["community_resolution"] = "none"
    ): PreProcessorOutput {
        return {
            expanded_query: expandedQuery,
            evidence_ids: [],
            entity_ids: [],
            predicate_ids: [],
            community_ids: [],
            community_labels: {},
            entity_details: {},
            predicate_details: {},
            entities_by_community: {},
            predicates_by_community: {},
            raw_entity_names: [],
            raw_predicate_names: [],
            chunk_ids: [],
            chunk_details: {},
            chunk_texts: {},
            query_type: "general",
            needs_pathing: false,
            needs_community: false,
            retrieval_route: route,
            community_resolution: communityResolution,
            coverage_community_ids: [],
        };
    }
}

export default PreProcessor;