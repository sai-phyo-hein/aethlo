import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { pickStarterCards, STARTER_POOL_SIZE } from "./starter-pool";

const locale = (lang: string) =>
  JSON.parse(readFileSync(`public/locales/${lang}/translation.json`, "utf-8")).chat.starter.cards;

// Deterministic random for repeatable draws.
function seeded(seed: number) {
  return () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
}

describe("starter question pool", () => {
  it("has 50 questions, each written in English and Thai", () => {
    expect(STARTER_POOL_SIZE).toBe(50);
    for (const lang of ["en", "th"]) {
      const cards = locale(lang);
      expect(Object.keys(cards)).toHaveLength(50);
      for (const c of Object.values(cards) as Record<string, string>[]) {
        expect(c.title && c.description && c.prompt).toBeTruthy();
        if (c.placeholder) expect(c.prompt).toContain(c.placeholder);
      }
    }
  });

  it("asks nothing at sub-district, district or province level", () => {
    const text = JSON.stringify([locale("en"), locale("th")]).toLowerCase();
    for (const w of ["district", "province", "ตำบล", "อำเภอ", "จังหวัด"]) expect(text).not.toContain(w);
  });

  it("draws 8 different cards, 6 of them analysis, and varies between draws", () => {
    const random = seeded(42);
    const a = pickStarterCards(random);
    const b = pickStarterCards(random);
    expect(a).toHaveLength(8);
    expect(new Set(a.map((c) => c.id)).size).toBe(8);
    expect(a.filter((c) => c.kind === "analysis")).toHaveLength(6);
    expect(a.map((c) => c.id)).not.toEqual(b.map((c) => c.id));
    for (const c of a) expect(locale("en")[c.id]).toBeTruthy();
  });
});
