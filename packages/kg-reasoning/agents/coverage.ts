/**
 * Community coverage: helpers that keep every community in a question's
 * scope from being silently dropped between retrieval and the answer.
 *
 * Without them, a question that spans many communities ("compare all
 * villages", "which หมู่ has the most debt?", anything scoped to a whole
 * ตำบล) loses communities at several points:
 *   1. the evidence search returns a global top 10 passages, so only the
 *      few villages that score highest get any evidence at all;
 *   2. Stage A may deselect every passage of a village;
 *   3. the aggregator keeps a global top 200 results, so a village whose
 *      results all score lower than another village's disappears;
 *   4. the synthesizer's map step fails as a whole if one community's
 *      summary call fails, and its single reduce step can skip communities.
 *
 * The fixes: search evidence per community (one filtered search each),
 * keep at least one passage per community after Stage A, select aggregator
 * results with a per-community floor, and in the synthesizer summarize per
 * community (bounded concurrency, retry, never drop), reduce in groups when
 * there are many, and check the final answer names every community.
 *
 * Everything here is pure so it can be unit-tested.
 */

/** How many communities one coverage question may fan out to. */
export function coverageMaxCommunities(): number {
    const n = Number(process.env.COVERAGE_MAX_COMMUNITIES);
    return Number.isFinite(n) && n >= 2 ? Math.floor(n) : 60;
}

// Words that ask about many or all communities at once, or for a
// comparison/ranking between them. English and Thai.
const COVERAGE_RE = new RegExp(
    [
        "\\b(all|every|each|compare|comparison|compared|versus|vs\\.?|across|rank|ranking|which (village|community|communities|villages|moo)|most|least|overall|differences?)\\b",
        "ทุก", "แต่ละ", "เปรียบเทียบ", "เทียบ", "ทั้งหมด", "หมู่บ้านไหน", "ชุมชนไหน", "หมู่ไหน", "ที่ไหนบ้าง", "มากที่สุด", "น้อยที่สุด", "ภาพรวม", "อันดับ", "ความแตกต่าง", "ต่างกัน",
    ].join("|"),
    "i"
);

/** A general question whose top passages span this many communities covers them all. */
export const SPREAD_COMMUNITIES = 3;

/** Does the question ask about many/all communities or compare them? */
export function isCoverageQuery(query: string): boolean {
    return COVERAGE_RE.test(query || "");
}

/**
 * Which communities a question must cover, or [] for an ordinary question.
 *
 * - A place that matched 2+ communities (a ตำบล, an อำเภอ, two named
 *   villages) always needs coverage: the user scoped the question to them.
 * - No place named: coverage only when the wording asks about all of them
 *   or compares them; otherwise the normal top passages are fine.
 */
export function coverageCommunityIds(params: {
    query: string;
    resolution: "matched" | "unscoped" | "llm";
    resolvedIds: string[];
    allIds: string[];
    /**
     * How many communities the plain top-passage search already reached.
     * A general question whose best passages come from several villages
     * is about all of them: without this, only the ~5 villages that won
     * the global top 10 got any evidence (and their own agent).
     */
    evidenceCommunities?: number;
}): string[] {
    const { query, resolution, resolvedIds, allIds } = params;
    let ids: string[] = [];
    if ((resolution === "matched" || resolution === "llm") && resolvedIds.length >= 2) ids = resolvedIds;
    else if (resolution === "unscoped" && (isCoverageQuery(query) || (params.evidenceCommunities ?? 0) >= SPREAD_COMMUNITIES)) ids = allIds;
    return Array.from(new Set(ids.filter(Boolean)));
}

/** Run fn over items with at most `limit` running at once; order kept. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return out;
}

/** Merge evidence lists, keeping the best-scored copy of each point id. */
export function mergeEvidence<E extends { id: string | number; score?: number }>(...lists: E[][]): E[] {
    const best = new Map<string, E>();
    for (const list of lists) {
        for (const e of list) {
            const k = String(e.id);
            const prev = best.get(k);
            if (!prev || (e.score ?? 0) > (prev.score ?? 0)) best.set(k, e);
        }
    }
    return Array.from(best.values());
}

/**
 * After Stage A: add back the best source of every community that has
 * sources but lost all of them, so a compared community never vanishes
 * because the selection call skipped it.
 */
export function ensureSourceFloor(
    selectedKeys: string[],
    sources: Record<string, { _community_id: string | null; _score: number | null }>
): string[] {
    const selected = new Set(selectedKeys);
    const covered = new Set(selectedKeys.map((k) => sources[k]?._community_id).filter(Boolean));
    const bestByCommunity = new Map<string, string>();
    for (const [key, s] of Object.entries(sources)) {
        const cid = s._community_id;
        if (!cid || covered.has(cid)) continue;
        const prev = bestByCommunity.get(cid);
        if (!prev || (s._score ?? 0) > (sources[prev]._score ?? 0)) bestByCommunity.set(cid, key);
    }
    for (const key of bestByCommunity.values()) selected.add(key);
    return Array.from(selected);
}

/**
 * Pick up to `max` items with a per-community floor: first every
 * community's best `floor` items (floor = max / communities, at least
 * `minFloor`, never more than `maxFloor`), then the rest by score. Items
 * come in already sorted by score, best first; the output is too.
 */
export function selectWithCommunityFloor<T>(
    rankedItems: T[],
    communitiesOf: (item: T) => string[],
    max: number,
    minFloor = 5,
    maxFloor = 40
): T[] {
    const communities = new Set<string>();
    for (const it of rankedItems) for (const c of communitiesOf(it)) communities.add(c);
    if (communities.size <= 1 || rankedItems.length <= max) return rankedItems.slice(0, max);

    const floor = Math.min(maxFloor, Math.max(minFloor, Math.floor(max / communities.size)));
    const taken = new Set<number>();
    const perCommunity = new Map<string, number>();
    rankedItems.forEach((it, i) => {
        const cids = communitiesOf(it);
        if (cids.some((c) => (perCommunity.get(c) ?? 0) < floor)) {
            taken.add(i);
            for (const c of cids) perCommunity.set(c, (perCommunity.get(c) ?? 0) + 1);
        }
    });
    // Floors may exceed max when there are many communities; that's the
    // point (coverage beats the global cap). Fill the rest by score.
    for (let i = 0; i < rankedItems.length && taken.size < max; i++) taken.add(i);
    return rankedItems.filter((_, i) => taken.has(i));
}

function norm(s: string): string {
    return (s || "").toLowerCase().replace(/\s+/g, "");
}

/** Names a community can be recognised by in an answer. */
function namesFor(id: string, label: string | undefined): string[] {
    const names = [id];
    if (label) {
        names.push(label);
        // Labels look like "บ้านแม่กำปอง หมู่ 3, ต.ห้วยแก้ว" — the part
        // before the first comma is how an answer usually names it.
        const head = label.split(/[,(]/)[0];
        if (head.trim()) names.push(head);
    }
    return names.map(norm).filter((n) => n.length >= 2);
}

/** Communities the answer never mentions, by id or label. */
export function missingCommunities(answer: string, ids: string[], labels: Record<string, string>): string[] {
    const hay = norm(answer);
    return ids.filter((id) => !namesFor(id, labels[id]).some((n) => hay.includes(n)));
}

/** Split into groups of at most `size`. */
export function chunk<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}
