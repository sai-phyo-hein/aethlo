import { describe, it, expect } from "vitest";
import {
    toCommunityLocations,
    resolveLocations,
    formatCommunityLabel,
    extractMooNumbersFromQuery,
    normalizePlaceName,
    knownPlacesSummary,
} from "./location-resolver";

// Placeholder registry — abstract names, not real data.
const metadata = [
    { unique_id: "c1", village_name: "บ้านหนองบัว", location_moo: "หมู่ 1", subdistrict: "ตำบลหนองบัว", district: "อำเภอเมือง", province: "จังหวัดตัวอย่าง" },
    { unique_id: "c2", village_name: "บ้านดอนแก้ว", location_moo: "2", subdistrict: "หนองบัว", district: "เมือง", province: "ตัวอย่าง" },
    { unique_id: "c3", village_name: "บ้านป่าสัก", location_moo: "หมู่ที่ ๒", subdistrict: "ท่าทราย", district: "อำเภอเมือง", province: "ตัวอย่าง" },
    { unique_id: "c4", village_name: "บ้านโคกสูง", location_moo: "4", subdistrict: "ท่าทราย", district: "บ้านไร่", province: "จังหวัดอื่นๆ" },
];
const locs = toCommunityLocations(metadata);
const ids = (q: string, hints: string[] = []) => resolveLocations(q, locs, hints);

describe("location-resolver", () => {
    it("reads fields and normalizes moo numbers, including Thai digits", () => {
        expect(locs.map((l) => l.moo)).toEqual(["1", "2", "2", "4"]);
    });

    it("falls back to unique_id for the moo when location_moo is missing", () => {
        const [l] = toCommunityLocations([{ unique_id: "หมู่-3_village-3" }]);
        expect(l.moo).toBe("3");
    });

    it("strips admin prefixes", () => {
        expect(normalizePlaceName("ตำบลหนองบัว")).toBe("หนองบัว");
        expect(normalizePlaceName("ต.หนองบัว")).toBe("หนองบัว");
        expect(normalizePlaceName("Ban Nong Bua")).toBe("nongbua");
        expect(normalizePlaceName("Bangkok")).toBe("bangkok");
    });

    it("parses moo numbers in Thai and English", () => {
        expect(extractMooNumbersFromQuery("ปัญหาในหมู่ที่ ๒ และ moo 4")).toEqual(["2", "4"]);
        expect(extractMooNumbersFromQuery("village 3 issues")).toEqual(["3"]);
    });

    it("no place named -> unscoped, all communities, no LLM needed", () => {
        const r = ids("What are the main health problems?");
        expect(r.status).toBe("unscoped");
        expect(r.communityIds).toHaveLength(4);
    });

    it("matches a village by name", () => {
        const r = ids("บ้านดอนแก้วมีปัญหาอะไรบ้าง");
        expect(r).toMatchObject({ status: "matched", level: "village", communityIds: ["c2"] });
    });

    it("matches a subdistrict to all its villages", () => {
        const r = ids("โครงการในตำบลท่าทราย");
        expect(r.status).toBe("matched");
        expect(r.level).toBe("subdistrict");
        expect(r.communityIds.sort()).toEqual(["c3", "c4"]);
    });

    it("treats a bare name shared by a village and its subdistrict as the subdistrict", () => {
        const r = ids("ตำบลหนองบัว มีกองทุนอะไรบ้าง");
        expect(r.level).toBe("subdistrict");
        expect(r.communityIds.sort()).toEqual(["c1", "c2"]);
    });

    it("but an explicit บ้าน prefix selects the village", () => {
        const r = ids("บ้านหนองบัว มีกองทุนอะไรบ้าง");
        expect(r).toMatchObject({ level: "village", communityIds: ["c1"] });
    });

    it("intersects moo number with a named subdistrict", () => {
        const r = ids("หมู่ 2 ตำบลท่าทราย");
        expect(r.communityIds).toEqual(["c3"]);
    });

    it("moo number alone matches every moo with that number", () => {
        expect(ids("หมู่ 2").communityIds.sort()).toEqual(["c2", "c3"]);
    });

    it("matches a province", () => {
        const r = ids("จังหวัดอื่นๆ");
        expect(r).toMatchObject({ level: "province", communityIds: ["c4"] });
    });

    it("uses router hints for misspelled / romanized places", () => {
        const r = ids("tell me about Ban Don Kaew", ["บ้านดอนแก้ว"]);
        expect(r.communityIds).toEqual(["c2"]);
    });

    it("an unmatched place -> unresolved, so the LLM fallback runs", () => {
        expect(ids("อำเภอไม่มีในระบบ").status).toBe("unresolved");
        expect(ids("หมู่ 9").status).toBe("unresolved");
    });

    it("formats a full label", () => {
        expect(formatCommunityLabel(locs[0])).toBe("บ้านหนองบัว (หมู่ 1), ต.หนองบัว, อ.เมือง, จ.ตัวอย่าง");
        expect(knownPlacesSummary(locs).split("\n")).toHaveLength(4);
    });
});
