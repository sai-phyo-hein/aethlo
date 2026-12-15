import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import HttpBackend from "i18next-http-backend";
import LanguageDetector from "i18next-browser-languagedetector";

export const SUPPORTED_LANGUAGES = ["en", "th"] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/** The language for anyone who has not picked one in the language menu. */
export const DEFAULT_LANGUAGE: SupportedLanguage = "th";

/**
 * Where a language picked in the language menu is kept. Only an explicit pick
 * is saved (see saveLanguageChoice), never a detected one. The old "language"
 * key also held languages guessed from the browser, so it is not read.
 */
const CHOICE_KEY = "aethlo-language";

/** Switch language and remember it as this browser's choice. */
export function saveLanguageChoice(lng: SupportedLanguage) {
  try {
    localStorage.setItem(CHOICE_KEY, lng);
  } catch {
    // storage blocked (private mode): the choice lasts for this visit
  }
  return i18n.changeLanguage(lng);
}

// Thai unless the person picked a language before; the browser's own
// language is not used.
const detector = new LanguageDetector();
detector.addDetector({ name: "appDefault", lookup: () => DEFAULT_LANGUAGE });

i18n
  .use(HttpBackend)
  .use(detector)
  .use(initReactI18next)
  .init({
    fallbackLng: "en",
    supportedLngs: [...SUPPORTED_LANGUAGES],
    // Only treat these as exact languages; avoids "en-US" subtags loading missing files
    load: "languageOnly",
    backend: {
      loadPath: "/locales/{{lng}}/translation.json",
    },
    detection: {
      order: ["localStorage", "appDefault"],
      lookupLocalStorage: CHOICE_KEY,
      // nothing is saved automatically: only saveLanguageChoice writes it
      caches: [],
    },
    interpolation: {
      escapeValue: false, // React already escapes by default
    },
  });

// Keep <html lang> in step, so the browser picks Thai fonts and line breaks.
i18n.on("languageChanged", (lng) => {
  document.documentElement.lang = lng;
});

export default i18n;
