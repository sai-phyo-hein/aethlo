import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Check, Globe } from "lucide-react";
import { SUPPORTED_LANGUAGES, saveLanguageChoice, type SupportedLanguage } from "@/i18n";

// Flag emoji per supported language
const FLAGS: Record<SupportedLanguage, string> = {
  en: "🇬🇧",
  th: "🇹🇭",
};

export const LanguageSwitcher = () => {
  const { i18n, t } = useTranslation();
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  const current = (i18n.language?.split("-")[0] as SupportedLanguage) || "en";

  // Close the dropdown when clicking outside it
  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  const select = (lng: SupportedLanguage) => {
    saveLanguageChoice(lng);
    setOpen(false);
  };

  return (
    <div className="relative" ref={wrapperRef}>
      <Button
        onClick={() => setOpen((v) => !v)}
        size="icon"
        variant="ghost"
        aria-label={t("language.label")}
        title={t("language.label")}
        className="h-9 w-9 hover:bg-zinc-100 text-zinc-600 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
      >
        <Globe className="h-4 w-4" />
      </Button>

      {open && (
        <div className="absolute right-0 mt-2 w-40 rounded-lg border border-zinc-200 bg-white shadow-lg z-50 dark:bg-zinc-900 dark:border-zinc-700 overflow-hidden">
          {SUPPORTED_LANGUAGES.map((lng) => {
            const label = lng === "en" ? t("language.english") : t("language.thai");
            const active = lng === current;
            return (
              <button
                key={lng}
                onClick={() => select(lng)}
                className={`flex items-center gap-2 w-full px-3 py-2 text-sm text-left transition-colors ${
                  active
                    ? "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                    : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                }`}
              >
                <span className="text-base leading-none">{FLAGS[lng]}</span>
                <span className="flex-1">{label}</span>
                {active && <Check className="h-3.5 w-3.5 text-cyan-400" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
