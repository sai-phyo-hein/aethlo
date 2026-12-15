/**
 * The lead agent's live search: evidence_registry search (optionally
 * scoped to villages) and the full source chunks from S3, one passage per
 * chunk. Kept apart from lead-agent.ts so that file stays testable without
 * Qdrant or S3.
 */

import { getManager } from "../agents/tools/qdrant-tools";
import { fetchS3Chunks, type ChunkRef } from "../agents/tools/chunk-tools";
import { mapLimit } from "../agents/coverage";
import type { Passage } from "./lead-agent";

const CHUNK_CHARS = 3000;

interface Evidence {
    community_id: string | null;
    chunk_id: string;
    score: number;
    evidence_quote: string;
    evidence_quote_en: string;
}

export async function searchPassagesLive(query: string, communityIds: string[] | undefined, limit: number): Promise<Passage[]> {
    const manager = getManager();
    let evidence: Evidence[];
    if (communityIds && communityIds.length > 1) {
        // Several villages: search each one, so every village gets its own
        // best passages instead of competing for one top list.
        let embeddings: number[][] | undefined;
        try {
            embeddings = await manager.getEvidenceEmbeddings([query]);
        } catch {
            embeddings = undefined;
        }
        const per = Math.max(2, Math.ceil(limit / communityIds.length));
        const lists = await mapLimit(communityIds, 8, async (cid) => {
            try {
                const found = await manager.searchEvidence([query], per, 0.2, [cid], embeddings);
                return found.filter((e) => e.community_id === cid);
            } catch (e) {
                console.warn(`[Lead] Search failed for ${cid}: ${e}`);
                return [];
            }
        });
        evidence = lists.flat();
    } else {
        evidence = await manager.searchEvidence([query], Math.max(limit, 1) * 2, 0.2, communityIds);
        if (communityIds?.length) evidence = evidence.filter((e) => !!e.community_id && communityIds.includes(e.community_id));
    }

    // One passage per chunk (several evidence points share a chunk), best first.
    const best = new Map<string, Evidence>();
    for (const e of evidence) {
        if (!e.community_id) continue;
        const k = `${e.community_id}::${e.chunk_id}`;
        if ((e.score ?? 0) > (best.get(k)?.score ?? -Infinity)) best.set(k, e);
    }
    const ranked = Array.from(best.values()).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    const chosen = communityIds && communityIds.length > 1 ? ranked : ranked.slice(0, limit);

    const refs: ChunkRef[] = chosen
        .filter((e) => Number.isInteger(Number(e.chunk_id)))
        .map((e) => ({ community_id: e.community_id as string, chunk_id: Number(e.chunk_id) }));
    const texts = new Map<string, string>();
    try {
        for (const r of await fetchS3Chunks(refs, CHUNK_CHARS)) {
            if ("community_id" in r && !r.error && r.text) texts.set(`${r.community_id}::${r.chunk_id}`, r.text);
        }
    } catch (e) {
        console.warn(`[Lead] Chunk fetch failed, using evidence quotes: ${e}`);
    }

    return chosen
        .map((e) => ({
            community_id: e.community_id as string,
            chunk_id: e.chunk_id,
            score: e.score ?? 0,
            text: texts.get(`${e.community_id}::${Number(e.chunk_id)}`) || e.evidence_quote || e.evidence_quote_en || "",
        }))
        .filter((p) => p.text.trim());
}
