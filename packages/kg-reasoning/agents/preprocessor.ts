/**
 * PreProcessor agent for multi-agent reasoning system.
 *
 * Runs a deterministic 9-step pipeline before the orchestrator:
 * 1. Query expansion (fast LLM)
 * 2-3. Evidence search (dense via QdrantToolsManager)
 * 4. Source structuring (indexed entity/predicate lists per evidence point)
 * 5. LLM filtering (return index-only selection)
 * 6. Restructure lists by LLM-selected indices
 * 7-8. Canonical ID lookup (embed + query entity/predicate registries) — parallel
 * 9. Assemble output with query type classification
 */

import { HumanMessage, SystemMessage } from "@langchain/core/messages";

import { getReasoningLLM } from "../utils/model-setup";
import { getManager } from "./tools/qdrant-tools";
import {
    QUERY_EXPANSION_SYSTEM_PROMPT,
    SOURCE_FILTER_SYSTEM_PROMPT,
} from "../prompts/preprocessor-prompts";

// ---------------------------------------------------------------------------
// Community-keyword heuristic (no LLM needed)
// ---------------------------------------------------------------------------
const COMMUNITY_KEYWORDS = /moo\s*\d|หมู่\s*\d|village|community|หมู่บ้าน|ชุมชน/i;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PreProcessorOutput {
    expanded_query: string;
    entity_ids: string[];
    predicate_ids: string[];
    community_ids: string[];
    entity_details: Record<string, { name: string; score: number; query: string }>;
    predicate_details: Record<string, { name: string; score: number; query: string }>;
    evidence_ids: string[];
    query_type: "pathing" | "exploration" | "community" | "general";
    needs_pathing: boolean;
    needs_community: boolean;
}

interface SourceEntry {
    entities: string[];
    predicates: string[];
    _raw_entities: string[];
    _raw_predicates: string[];
    // FIX 5: store per-source so restructureByIndices never uses positional
    // indexing into the deduplicated communityIds list.
    _community_id: string | null;
    // Qdrant point id of the evidence hit this source came from, retained so
    // the filtered evidence ids can be surfaced for persistence.
    _evidence_id: string | null;
    // Evidence quote carried per-source so the filter LLM has grounding context
    // for the bare entity/predicate names. Predicates are plain strings here,
    // so the quote lives at the source level, not on each predicate.
    _evidence_quote: string;
    _evidence_quote_en: string;
}

// ---------------------------------------------------------------------------
// PreProcessor class
// ---------------------------------------------------------------------------

export class PreProcessor {
    llmProvider: string;
    llmModel: string;
    llm: any = null;
    qdrantManager: any = null;

    constructor(llmProvider: string, llmModel?: string) {
        this.llmProvider = llmProvider;
        this.llmModel = llmModel || process.env.PREPROCESSING_MODEL || process.env.WORKER_MODEL || "gpt-4o-mini";
    }

    // ------------------------------------------------------------------
    // Public entry point
    // ------------------------------------------------------------------

    async run(userQuery: string): Promise<PreProcessorOutput> {
        // Step 1 – expand
        const expanded = await this.expandQuery(userQuery);
        console.log(`  📝 Expanded query: ${expanded.substring(0, 120)}...`);

        // Steps 2-3 – evidence search
        const evidence = await this.searchEvidence(expanded);
        console.log(`  🔎 Evidence points: ${evidence.length}`);
        if (!evidence.length) {
            return this.emptyResult(expanded);
        }

        // Step 4 – structure sources
        const { sources, communityIds } = this.structureSources(evidence);
        console.log(`  📋 Structured ${Object.keys(sources).length} sources, ${communityIds.length} communities`);

        // Steps 5-6 – filter with LLM
        let filteredEntities: string[];
        let filteredPredicates: string[];
        let filteredCommunities: string[];
        let filteredEvidenceIds: string[];

        try {
            const filterResult = await this.filterWithLLM(userQuery, expanded, sources);
            const restructured = this.restructureByIndices(sources, filterResult);
            filteredEntities = restructured.entities;
            filteredPredicates = restructured.predicates;
            filteredCommunities = restructured.communities;
            filteredEvidenceIds = restructured.evidenceIds;
            console.log(`  🎯 Filtered: ${filteredEntities.length} entities, ${filteredPredicates.length} predicates, ${filteredEvidenceIds.length} evidence`);
        } catch (e) {
            // Inclusive fallback: use everything from evidence
            console.log(`  ⚠️  LLM filter failed (${e}), using all evidence items`);
            const allItems = this.allFromSources(sources, communityIds);
            filteredEntities = allItems.entities;
            filteredPredicates = allItems.predicates;
            filteredCommunities = allItems.communities;
            filteredEvidenceIds = allItems.evidenceIds;
        }

        if (!filteredEntities.length && !filteredPredicates.length) {
            console.log("  ⚠️  No entities or predicates after filtering");
            return this.emptyResult(expanded);
        }

        // Steps 7-8 – canonical ID lookup (parallel)
        const [entityResult, predicateResult] = await Promise.all([
            this.lookupEntities(filteredEntities),
            this.lookupPredicates(filteredPredicates),
        ]);
        const entityIds = entityResult.ids;
        const entityDetails = entityResult.details;
        const predicateIds = predicateResult.ids;
        const predicateDetails = predicateResult.details;

        console.log(`  🔗 Resolved: ${entityIds.length} entity IDs, ${predicateIds.length} predicate IDs`);

        // Step 9 – assemble output
        return this.buildOutput(
            userQuery,
            expanded,
            entityIds,
            entityDetails,
            predicateIds,
            predicateDetails,
            filteredCommunities,
            filteredEvidenceIds
        );
    }

    // ------------------------------------------------------------------
    // Step 1 – Query Expansion
    // ------------------------------------------------------------------

    private async expandQuery(userQuery: string): Promise<string> {
        const llm = await this.getLLM();
        const messages = [
            new SystemMessage({ content: QUERY_EXPANSION_SYSTEM_PROMPT }),
            new HumanMessage({ content: userQuery }),
        ];
        const response = await llm.invoke(messages);
        return (response.content as string).trim();
    }

    // ------------------------------------------------------------------
    // Steps 2-3 – Evidence Search
    // ------------------------------------------------------------------

    private async searchEvidence(expandedQuery: string): Promise<any[]> {
        const manager = this.getQdrantManager();
        return manager.searchEvidence([expandedQuery], 10, 0.2);
    }

    // ------------------------------------------------------------------
    // Step 4 – Source Structuring
    // ------------------------------------------------------------------

    private structureSources(
        evidence: any[]
    ): { sources: Record<string, SourceEntry>; communityIds: string[] } {
        const sources: Record<string, SourceEntry> = {};
        const communityIds: string[] = [];

        for (let i = 0; i < evidence.length; i++) {
            const point = evidence[i];
            const entities: string[] = point.entities || [];
            const predicates: string[] = point.predicates || [];
            const cid = point.community_id;

            sources[`source_${i}`] = {
                entities: entities.map((e: string, j: number) => `${j}. ${e}`),
                predicates: predicates.map((p: string, j: number) => `${j}. ${p}`),
                _raw_entities: entities,
                _raw_predicates: predicates,
                // FIX 5: store community_id directly so restructureByIndices
                // can read it without positional indexing into communityIds.
                _community_id: cid ?? null,
                _evidence_id: point.id ?? null,
                _evidence_quote: point.evidence_quote ?? "",
                _evidence_quote_en: point.evidence_quote_en ?? "",
            };
            if (cid && !communityIds.includes(cid)) {
                communityIds.push(cid);
            }
        }

        return { sources, communityIds };
    }

    // ------------------------------------------------------------------
    // Step 5 – LLM Filtering
    // ------------------------------------------------------------------

    private async filterWithLLM(
        userQuery: string,
        expandedQuery: string,
        sources: Record<string, SourceEntry>
    ): Promise<any> {
        // Build the per-source payload sent to the filter LLM. community_id and
        // the evidence_quote give the model grounding context for the bare
        // entity/predicate names. (Predicates are plain strings here, so the
        // quote is attached at the source level, not per-predicate.)
        const cleanSources: Record<string, any> = {};
        for (const [key, val] of Object.entries(sources)) {
            cleanSources[key] = {
                community_id: val._community_id,
                evidence_quote: val._evidence_quote,
                evidence_quote_en: val._evidence_quote_en,
                entities: val.entities,
                predicates: val.predicates,
            };
        }

        const sourcesJson = JSON.stringify(cleanSources, null, 2);

        const humanMsg =
            `User Question: ${userQuery}\n\n` +
            `Expanded Query: ${expandedQuery}\n\n` +
            `Sources:\n${sourcesJson}`;

        const messages = [
            new SystemMessage({ content: SOURCE_FILTER_SYSTEM_PROMPT }),
            new HumanMessage({ content: humanMsg }),
        ];

        const llm = await this.getLLM();
        const response = await llm.invoke(messages);
        return this.parseFilterResponse(response.content as string);
    }

    private parseFilterResponse(text: string): any {
        // Try code fence first
        let match = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
        if (match) {
            return JSON.parse(match[1]);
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

        throw new Error("Could not parse filter response as JSON");
    }

    // ------------------------------------------------------------------
    // Step 6 – Restructure by indices
    // ------------------------------------------------------------------

    private restructureByIndices(
        sources: Record<string, SourceEntry>,
        filterResult: any,
    ): { entities: string[]; predicates: string[]; communities: string[]; evidenceIds: string[] } {
        const entitySet = new Set<string>();
        const predicateSet = new Set<string>();
        const survivingCommunities = new Set<string>();
        const evidenceIdSet = new Set<string>();

        // Collect all community IDs across sources for the fallback case.
        const allCommunityIds = Array.from(new Set(
            Object.values(sources)
                .map(s => s._community_id)
                .filter((c): c is string => c !== null)
        ));

        const filterSources = filterResult?.sources || {};

        for (const [sourceKey, sourceData] of Object.entries(sources)) {
            const f = filterSources[sourceKey];
            if (!f?.relevant) continue;

            const rawEntities = sourceData._raw_entities;
            const rawPredicates = sourceData._raw_predicates;

            for (const idx of (f.entity_indices || [])) {
                if (idx >= 0 && idx < rawEntities.length) {
                    entitySet.add(rawEntities[idx]);
                }
            }

            for (const idx of (f.predicate_indices || [])) {
                if (idx >= 0 && idx < rawPredicates.length) {
                    predicateSet.add(rawPredicates[idx]);
                }
            }

            // FIX 5: read community_id stored directly on the source —
            // the old positional communityIds[srcIdx] was unrelated to
            // source_N because communityIds is a deduplicated list.
            const cid = sourceData._community_id;
            if (cid) survivingCommunities.add(cid);

            // A source that survived filtering => its evidence hit is "filtered
            // evidence". Surface its Qdrant point id for persistence.
            if (sourceData._evidence_id) evidenceIdSet.add(sourceData._evidence_id);
        }

        // Fallback: keep all communities if none survived filtering
        if (survivingCommunities.size === 0 && allCommunityIds.length > 0) {
            allCommunityIds.forEach(c => survivingCommunities.add(c));
        }

        return {
            entities: Array.from(entitySet).sort(),
            predicates: Array.from(predicateSet).sort(),
            communities: Array.from(survivingCommunities).sort(),
            evidenceIds: Array.from(evidenceIdSet).sort(),
        };
    }

    private allFromSources(
        sources: Record<string, SourceEntry>,
        communityIds: string[]
    ): { entities: string[]; predicates: string[]; communities: string[]; evidenceIds: string[] } {
        const entitySet = new Set<string>();
        const predicateSet = new Set<string>();
        const evidenceIdSet = new Set<string>();
        for (const val of Object.values(sources)) {
            val._raw_entities.forEach(e => entitySet.add(e));
            val._raw_predicates.forEach(p => predicateSet.add(p));
            if (val._evidence_id) evidenceIdSet.add(val._evidence_id);
        }
        return {
            entities: Array.from(entitySet).sort(),
            predicates: Array.from(predicateSet).sort(),
            communities: communityIds,
            evidenceIds: Array.from(evidenceIdSet).sort(),
        };
    }

    // ------------------------------------------------------------------
    // Steps 7-8 – Canonical ID Lookup
    // ------------------------------------------------------------------

    private async lookupEntities(
        entityNames: string[]
    ): Promise<{ ids: string[]; details: Record<string, any> }> {
        if (!entityNames.length) return { ids: [], details: {} };

        const manager = this.getQdrantManager();
        const results = await manager.getCanonicalEntities(entityNames, 1, 0.7);

        const ids: string[] = [];
        const details: Record<string, any> = {};

        for (const r of results) {
            const cid = r.canonical_id || "";
            if (cid && !(cid in details)) {
                ids.push(cid);
                details[cid] = {
                    name: r.name || "",
                    score: r.score || 0,
                    query: r.query || "",
                };
            }
        }

        return { ids, details };
    }

    private async lookupPredicates(
        predicateNames: string[]
    ): Promise<{ ids: string[]; details: Record<string, any> }> {
        if (!predicateNames.length) return { ids: [], details: {} };

        const manager = this.getQdrantManager();
        const results = await manager.getCanonicalPredicates(predicateNames, 1, 0.7);

        const ids: string[] = [];
        const details: Record<string, any> = {};

        for (const r of results) {
            const cid = r.canonical_id || "";
            if (cid && !(cid in details)) {
                ids.push(cid);
                details[cid] = {
                    name: r.name || "",
                    score: r.score || 0,
                    query: r.query || "",
                };
            }
        }

        return { ids, details };
    }

    // ------------------------------------------------------------------
    // Step 9 – Build Output
    // ------------------------------------------------------------------

    private buildOutput(
        userQuery: string,
        expandedQuery: string,
        entityIds: string[],
        entityDetails: Record<string, any>,
        predicateIds: string[],
        predicateDetails: Record<string, any>,
        communityIds: string[],
        evidenceIds: string[]
    ): PreProcessorOutput {
        const { queryType, needsPathing, needsCommunity } = this.classifyQuery(
            userQuery,
            entityIds,
            communityIds
        );

        return {
            expanded_query: expandedQuery,
            entity_ids: entityIds,
            predicate_ids: predicateIds,
            community_ids: communityIds,
            entity_details: entityDetails,
            predicate_details: predicateDetails,
            evidence_ids: evidenceIds,
            query_type: queryType,
            needs_pathing: needsPathing,
            needs_community: needsCommunity,
        };
    }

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

    private async getLLM() {
        if (!this.llm) {
            this.llm = await getReasoningLLM(this.llmProvider, this.llmModel, 0.1);
        }
        return this.llm;
    }

    private getQdrantManager() {
        if (!this.qdrantManager) {
            this.qdrantManager = getManager();
        }
        return this.qdrantManager;
    }

    private emptyResult(expandedQuery: string = ""): PreProcessorOutput {
        return {
            expanded_query: expandedQuery,
            entity_ids: [],
            predicate_ids: [],
            community_ids: [],
            entity_details: {},
            predicate_details: {},
            evidence_ids: [],
            query_type: "general",
            needs_pathing: false,
            needs_community: false,
        };
    }
}

export default PreProcessor;