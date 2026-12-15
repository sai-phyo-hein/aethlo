import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { MANUAL_SECTIONS } from "./sections";

const manual = (lang: string) =>
  JSON.parse(readFileSync(`public/locales/${lang}/translation.json`, "utf-8")).manual;

describe("user manual", () => {
  it("has every chapter written in English and Thai", () => {
    for (const lang of ["en", "th"]) {
      const m = manual(lang);
      expect(Object.keys(m.sections).sort()).toEqual(MANUAL_SECTIONS.map((s) => s.id).sort());
      for (const s of MANUAL_SECTIONS) {
        const text = m.sections[s.id];
        expect(text.title && text.intro).toBeTruthy();
        // one caption per picture at most
        expect((text.captions ?? []).length).toBeLessThanOrEqual(s.images.length);
      }
    }
  });

  it("has every picture in English, and in Thai unless it falls back", () => {
    for (const s of MANUAL_SECTIONS) {
      for (const image of s.images) {
        expect(existsSync(`public/manual/en/${image}.webp`), `en/${image}`).toBe(true);
      }
    }
    const missingThai = MANUAL_SECTIONS.flatMap((s) => s.images).filter((i) => !existsSync(`public/manual/th/${i}.webp`));
    // Only the AWS email (English in both languages) has no Thai picture.
    expect(missingThai).toEqual(["ses-email"]);
  });
});
