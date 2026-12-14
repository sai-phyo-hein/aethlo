/**
 * Deterministic location resolution against metadata_registry.
 *
 * metadata_registry records now carry an administrative hierarchy next to
 * unique_id (the community_id used everywhere else in the pipeline):
 *
 *   village_name   — e.g. "บ้านหนองบัว"
 *   location_moo   — e.g. "หมู่ 2" / "2"
 *   subdistrict    — ตำบล
 *   district       — อำเภอ
 *   province       — จังหวัด
 *
 * With those fields a user's "หมู่ 2", "Ban Nong Bua" or "อำเภอเมือง" can be
 * matched to community_ids with plain string comparison, so the preprocessor
 * no longer needs an LLM call to resolve communities in the common case, and
 * the resolved ids can be pushed into the Qdrant evidence search as a filter
 * (top-k inside the right village, instead of top-k globally and then
 * thrown away).
 *
 * Pure functions only — no Qdrant, no LLM — so this is cheap to unit test.
 */

export type LocationLevel = "village" | "subdistrict" | "district" | "province";

export interface CommunityLocation {
    unique_id: string;
    village_name: string;
    moo: string;
    subdistrict: string;
    district: string;
    province: string;
}

export interface LocationResolution {
    /**
     * "matched": one or more communities matched a place named in the query.
     * "unscoped": the query names no place at all, so every community is in
     *   scope (the same answer COMMUNITY_FILTER_SYSTEM_PROMPT would give).
     * "unresolved": the query looks location-scoped but nothing matched
     *   (typo, unknown place) — caller should fall back to the LLM resolver.
     */
    status: "matched" | "unscoped" | "unresolved";
    communityIds: string[];
    /** The most specific level that matched, when status is "matched". */
    level?: LocationLevel;
}

// Field aliases — the registry was edited by hand, so accept the obvious
// spellings rather than silently missing a field.
const FIELD_ALIASES: Record<keyof Omit<CommunityLocation, "unique_id">, string[]> = {
    village_name: ["village_name", "village", "location_village"],
    moo: ["location_moo", "moo", "village_no", "village_number"],
    subdistrict: ["subdistrict", "sub_district", "subDistrict", "tambon"],
    district: ["district", "amphoe"],
    province: ["province", "changwat"],
};

const THAI_DIGITS = "๐๑๒๓๔๕๖๗๘๙";

function toAsciiDigits(s: string): string {
    return s.replace(/[๐-๙]/g, (d) => String(THAI_DIGITS.indexOf(d)));
}

// Administrative prefixes stripped before comparing names, so "ตำบลหนองบัว",
// "ต.หนองบัว" and "หนองบัว" all compare equal. Longest first.
const ADMIN_PREFIXES = [
    "หมู่บ้าน", "จังหวัด", "อำเภอ", "ตำบล", "บ้าน", "จ.", "อ.", "ต.",
    "sub-district", "subdistrict", "district", "province", "tambon", "amphoe",
    "changwat", "village", "ban",
];
const ADMIN_SUFFIXES = ["sub-district", "subdistrict", "district", "province", "village"];

/** Lowercase, strip whitespace/punctuation, Thai digits -> ASCII. */
export function normalizeText(s: string): string {
    return toAsciiDigits(String(s || "").normalize("NFC").toLowerCase())
        .replace(/[\s\-_.,()/'"]+/g, "");
}

/** Normalize a place name and strip admin prefixes/suffixes. */
export function normalizePlaceName(s: string): string {
    let v = String(s || "").normalize("NFC").toLowerCase().trim();
    let changed = true;
    while (changed) {
        changed = false;
        for (const p of ADMIN_PREFIXES) {
            if (v.startsWith(p) && v.length > p.length) {
                // Latin prefixes must be followed by a separator ("ban nong
                // bua", not "bangkok").
                const isLatin = /^[a-z]/.test(p);
                if (isLatin && !/[\s\-_.]/.test(v.charAt(p.length))) continue;
                v = v.slice(p.length).trim();
                changed = true;
            }
        }
        for (const sfx of ADMIN_SUFFIXES) {
            if (v.endsWith(" " + sfx)) {
                v = v.slice(0, -sfx.length).trim();
                changed = true;
            }
        }
    }
    return normalizeText(v);
}

function pickField(payload: Record<string, any>, aliases: string[]): string {
    for (const k of aliases) {
        const v = payload?.[k];
        if (v !== undefined && v !== null && String(v).trim()) return String(v).trim();
    }
    return "";
}

/** Extract a bare moo number ("หมู่ที่ ๒" -> "2"), or "" if none. */
export function extractMooNumber(s: string): string {
    const m = toAsciiDigits(String(s || "")).match(/\d+/);
    return m ? String(parseInt(m[0], 10)) : "";
}

/** Read the location fields off raw metadata_registry payloads. */
export function toCommunityLocations(allMetadata: Record<string, any>[]): CommunityLocation[] {
    const out: CommunityLocation[] = [];
    for (const payload of allMetadata || []) {
        const uid = payload?.unique_id;
        if (!uid) continue;
        let moo = extractMooNumber(pickField(payload, FIELD_ALIASES.moo));
        if (!moo) {
            // Older records only encode the moo in unique_id (หมู่-1_village-1).
            const m = toAsciiDigits(String(uid)).match(/(?:หมู่|moo)\D{0,3}(\d+)/i);
            if (m) moo = String(parseInt(m[1], 10));
        }
        out.push({
            unique_id: String(uid),
            village_name: pickField(payload, FIELD_ALIASES.village_name),
            moo,
            subdistrict: pickField(payload, FIELD_ALIASES.subdistrict),
            district: pickField(payload, FIELD_ALIASES.district),
            province: pickField(payload, FIELD_ALIASES.province),
        });
    }
    return out;
}

/**
 * Human-readable label, most specific first:
 * "บ้านหนองบัว (หมู่ 2), ต.X, อ.Y, จ.Z". Falls back to unique_id.
 */
export function formatCommunityLabel(loc: CommunityLocation): string {
    const head: string[] = [];
    if (loc.village_name) head.push(loc.village_name);
    if (loc.moo) head.push(loc.village_name ? `(หมู่ ${loc.moo})` : `หมู่ ${loc.moo}`);
    const parts: string[] = [];
    if (head.length) parts.push(head.join(" "));
    if (loc.subdistrict) parts.push(`ต.${stripThaiAdminPrefix(loc.subdistrict)}`);
    if (loc.district) parts.push(`อ.${stripThaiAdminPrefix(loc.district)}`);
    if (loc.province) parts.push(`จ.${stripThaiAdminPrefix(loc.province)}`);
    return parts.length ? parts.join(", ") : loc.unique_id;
}

function stripThaiAdminPrefix(s: string): string {
    return s.replace(/^(จังหวัด|อำเภอ|ตำบล|จ\.|อ\.|ต\.)\s*/, "");
}

/**
 * Compact list of the places this deployment knows about — fed to the
 * expand+route prompt so the model can map a misspelled or transliterated
 * place name back to its registry spelling.
 */
export function knownPlacesSummary(locations: CommunityLocation[], maxChars = 3000): string {
    const lines = locations.map((l) => `- ${formatCommunityLabel(l)}`);
    const uniq = Array.from(new Set(lines));
    let out = "";
    for (const line of uniq) {
        if (out.length + line.length + 1 > maxChars) {
            out += `- ... (${uniq.length} communities in total)`;
            break;
        }
        out += line + "\n";
    }
    return out.trim();
}

// "หมู่ 2", "หมู่ที่ ๒", "ม.2", "moo 2", "village 2", "village no. 2"
const MOO_IN_QUERY_RE = /(?:หมู่(?:บ้าน)?\s*(?:ที่)?|ม\.|\bmoo\b|\bvillage\s*(?:no\.?|number|#)?)\s*([0-9๐-๙]+)/gi;
// Words that say "this question is about a place" even when we can't match it.
const ADMIN_WORDS_RE = /ตำบล|อำเภอ|จังหวัด|\bsub-?district\b|\bdistrict\b|\bprovince\b|\btambon\b|\bamphoe\b|\bchangwat\b/i;

export function extractMooNumbersFromQuery(query: string): string[] {
    const nums = new Set<string>();
    for (const m of String(query || "").matchAll(MOO_IN_QUERY_RE)) {
        const n = extractMooNumber(m[1]);
        if (n) nums.add(n);
    }
    return Array.from(nums);
}

function nameMatches(haystackNorm: string, value: string): boolean {
    const v = normalizePlaceName(value);
    if (!v) return false;
    // Very short names ("นา", "ban") would match everywhere.
    const isThai = /[ก-๙]/.test(v);
    if (v.length < (isThai ? 3 : 4)) return false;
    return haystackNorm.includes(v);
}

/**
 * Resolve which community_ids a query is about, by string matching against
 * the registry's location fields.
 *
 * @param query  - the user's question
 * @param locations - from toCommunityLocations()
 * @param hints  - optional extra place strings (e.g. the router LLM's
 *   normalized "places" output); matched exactly like the query text.
 *
 * Narrowing rule: the most specific level that matched wins (village/moo
 * over subdistrict over district over province), then it is intersected with
 * any broader level the query also named — "หมู่ 2 ตำบลA" keeps only moo 2
 * of ตำบลA, not every moo 2. If that intersection is empty the specific
 * match is kept on its own.
 */
export function resolveLocations(
    query: string,
    locations: CommunityLocation[],
    hints: string[] = []
): LocationResolution {
    const all = locations.map((l) => l.unique_id);
    if (!locations.length) return { status: "unresolved", communityIds: [] };

    const text = [query, ...hints].join(" \n ");
    const hay = normalizeText(text);
    const mooNums = new Set(extractMooNumbersFromQuery(text));

    const matchedBy: Record<LocationLevel, Set<string>> = {
        village: new Set(), subdistrict: new Set(), district: new Set(), province: new Set(),
    };
    // Which values were named at each broader level — to intersect against.
    const namedValues: Record<LocationLevel, Set<string>> = {
        village: new Set(), subdistrict: new Set(), district: new Set(), province: new Set(),
    };

    for (const loc of locations) {
        for (const level of ["subdistrict", "district", "province"] as const) {
            const v = loc[level];
            if (v && nameMatches(hay, v)) {
                matchedBy[level].add(loc.unique_id);
                namedValues[level].add(normalizePlaceName(v));
            }
        }
    }
    const broaderNamed = new Set([
        ...namedValues.subdistrict, ...namedValues.district, ...namedValues.province,
    ]);

    for (const loc of locations) {
        let villageHit = !!(loc.moo && mooNums.has(loc.moo));
        if (!villageHit && loc.village_name && nameMatches(hay, loc.village_name)) {
            // Villages are often named after their ตำบล (บ้านหนองบัว in
            // ตำบลหนองบัว). When the bare name also matched a broader level,
            // only count it as the village if the query says so explicitly
            // ("บ้านหนองบัว", "ban nong bua", "หมู่บ้านหนองบัว").
            const v = normalizePlaceName(loc.village_name);
            const explicit = ["บ้าน", "ban", "village", "หมู่บ้าน"].some((p) => hay.includes(p + v));
            villageHit = !broaderNamed.has(v) || explicit;
        }
        if (villageHit) matchedBy.village.add(loc.unique_id);
    }

    const order: LocationLevel[] = ["village", "subdistrict", "district", "province"];
    const mostSpecific = order.find((lvl) => matchedBy[lvl].size > 0);

    if (!mostSpecific) {
        const looksScoped = mooNums.size > 0 || ADMIN_WORDS_RE.test(query) || hints.length > 0;
        return looksScoped
            ? { status: "unresolved", communityIds: [] }
            : { status: "unscoped", communityIds: all };
    }

    let ids = Array.from(matchedBy[mostSpecific]);
    const byId = new Map(locations.map((l) => [l.unique_id, l]));
    const broader = order.slice(order.indexOf(mostSpecific) + 1);
    for (const lvl of broader) {
        if (!namedValues[lvl].size) continue;
        const narrowed = ids.filter((id) => {
            const v = byId.get(id)?.[lvl as "subdistrict" | "district" | "province"];
            return v ? namedValues[lvl].has(normalizePlaceName(v)) : false;
        });
        if (narrowed.length) ids = narrowed;
    }

    return { status: "matched", communityIds: ids, level: mostSpecific };
}
