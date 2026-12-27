/**
 * Graph lookup for the lead agent: the knowledge-graph relationships behind
 * a set of passages, and what those same things are linked to elsewhere in
 * the same village.
 *
 * It runs by itself after every passage search (the lead's and each village
 * worker's), so the graph contributes to answers without the model having to
 * choose the much slower graph_analysis tool. No model calls: at most two
 * Cypher queries per lookup.
 *
 *   1. direct: relationships extracted from the passages' own chunks
 *      (edges carry the same community_id + chunk_id as the passages).
 *   2. linked: other relationships, in the same village, of the things found
 *      in step 1. Hubs (more than MAX_HUB_LINKS relationships in the village,
 *      e.g. the village itself) are not followed; they connect to everything.
 *
 * Best effort: when Neo4j fails or is slow, the answer continues from the
 * passages, and lookups are switched off for the rest of that answer.
 */

import { _getManager as getNeo4jManager } from "../agents/tools/neo4j-tools";

export interface PassageRef {
    community_id: string;
    chunk_id: string | number;
}

/** village id -> readable relationship lines, most relevant first. */
export type GraphFacts = Map<string, string[]>;

export type GraphFactsLookup = (passages: PassageRef[], perVillage: number) => Promise<GraphFacts>;

export type RunCypher = (query: string, params: Record<string, unknown>, limit: number) => Promise<Record<string, any>[]>;

const MAX_HUB_LINKS = 25;
const MAX_ROWS = 400;
const TIMEOUT_MS = 10_000;

/** Bookkeeping or already used elsewhere; not facts about the relationship. */
const SKIP_PROPS = new Set(["community_id", "chunk_id", "canonical_id", "updated_at", "created_at", "label", "status"]);

const EDGE_KEY = "r.community_id + '::' + toString(toInteger(r.chunk_id))";
const EDGE_RETURN = `RETURN startNode(r).canonical_id AS sid, startNode(r).name AS subject, type(r) AS predicate,
       endNode(r).canonical_id AS oid, endNode(r).name AS object,
       r.community_id AS community_id, toInteger(r.chunk_id) AS chunk_id, properties(r) AS props`;

const DIRECT_QUERY = `MATCH ()-[r]->()
WHERE r.community_id IN $community_ids AND ${EDGE_KEY} IN $chunk_keys
${EDGE_RETURN}
LIMIT ${MAX_ROWS}`;

const LINKED_QUERY = `MATCH (n)-[r]-()
WHERE n.canonical_id IN $entity_ids
  AND r.community_id IN $community_ids
  AND r.community_id + '::' + n.canonical_id IN $seed_keys
WITH n, r.community_id AS cid, collect(DISTINCT r) AS rels
WHERE size(rels) <= ${MAX_HUB_LINKS}
UNWIND rels AS r
WITH DISTINCT r
WHERE r.chunk_id IS NULL OR NOT ${EDGE_KEY} IN $chunk_keys
${EDGE_RETURN}
LIMIT ${MAX_ROWS}`;

/** Neo4j integers arrive as {low, high} after the manager's serialization. */
function plain(v: any): any {
    return v && typeof v === "object" && typeof v.low === "number" ? v.low : v;
}

function factLine(row: Record<string, any>): string | null {
    const { subject, object, predicate } = row;
    if (!subject || !object || !predicate) return null;
    const extra = Object.entries(row.props ?? {})
        .map(([k, v]) => [k, plain(v)] as const)
        .filter(([k, v]) => !SKIP_PROPS.has(k) && (typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && !!v.trim() && v.length <= 120)))
        .map(([k, v]) => `${k}: ${v}`);
    return `${subject} → ${predicate} → ${object}${extra.length ? ` (${extra.join("; ")})` : ""}`;
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            p,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

const runLive: RunCypher = (query, params, limit) => getNeo4jManager().executeCypherQuery(query, params, limit);

/** One lookup function per answer (it remembers when the graph is down). */
export function createGraphFactsLookup(run: RunCypher = runLive, timeoutMs = TIMEOUT_MS): GraphFactsLookup {
    let down = false;

    const query = async (cypher: string, params: Record<string, unknown>) => {
        const rows = await run(cypher, params, MAX_ROWS);
        // The manager reports a failed query as one {error} row.
        if (rows[0]?.error) throw new Error(String(rows[0].error));
        return rows;
    };

    return async (passages, perVillage) => {
        const facts: GraphFacts = new Map();
        const keys: string[] = [];
        for (const p of passages) {
            const chunk = Number(p.chunk_id);
            const key = `${p.community_id}::${chunk}`;
            if (Number.isInteger(chunk) && !keys.includes(key)) keys.push(key);
        }
        if (down || !keys.length || perVillage < 1) return facts;
        const communityIds = [...new Set(passages.map((p) => p.community_id))];

        const add = (rows: Record<string, any>[], max: number) => {
            for (const row of rows) {
                const line = factLine(row);
                if (!line) continue;
                const lines = facts.get(row.community_id) ?? [];
                if (lines.length >= max || lines.includes(line)) continue;
                facts.set(row.community_id, [...lines, line]);
            }
        };

        const lookup = async () => {
            const params = { community_ids: communityIds, chunk_keys: keys };
            const direct = await query(DIRECT_QUERY, params);
            // Passages come best first; keep their relationships in that order.
            const rank = (row: Record<string, any>) => keys.indexOf(`${row.community_id}::${plain(row.chunk_id)}`);
            direct.sort((a, b) => rank(a) - rank(b));

            const seeds: string[] = [];
            const entityIds = new Set<string>();
            for (const row of direct) {
                for (const id of [row.sid, row.oid]) {
                    if (!id) continue;
                    entityIds.add(id);
                    const seed = `${row.community_id}::${id}`;
                    if (!seeds.includes(seed)) seeds.push(seed);
                }
            }
            // Leave room for linked relationships: they are what passages alone miss.
            add(direct, seeds.length ? Math.ceil(perVillage * 0.6) : perVillage);
            if (seeds.length) {
                const linked = await query(LINKED_QUERY, { ...params, entity_ids: [...entityIds], seed_keys: seeds });
                const seedRank = (row: Record<string, any>) =>
                    Math.min(...[row.sid, row.oid].map((id) => seeds.indexOf(`${row.community_id}::${id}`)).filter((i) => i >= 0), seeds.length);
                linked.sort((a, b) => seedRank(a) - seedRank(b));
                add(linked, perVillage);
                add(direct, perVillage); // fill what is left
            }
        };

        try {
            await withTimeout(lookup(), timeoutMs);
        } catch (e) {
            down = true;
            console.warn(`[Lead] Graph lookup failed, continuing from passages only: ${e}`);
        }
        return facts;
    };
}
