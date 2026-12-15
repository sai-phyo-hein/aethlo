import { useTranslation } from "react-i18next";
import type { LucideIcon } from "lucide-react";
import {
  ChartColumn,
  Droplets,
  GitCompareArrows,
  ListOrdered,
  Map,
  MapPin,
  Network,
  Sparkles,
  Sprout,
} from "lucide-react";

/**
 * Starter cards shown on an empty chat (first visit and after "New Chat").
 *
 * Weighted toward analysis: six of the eight cards ask for an analysis. Each
 * card's title/description/prompt live under chat.starter.cards.<id> in the
 * locale files, so the prompt is sent in the language the user picked.
 *
 * - action "send": clicking sends the prompt straight away. These prompts name
 *   no place, so the backend's location resolver covers all communities.
 * - action "fill": the prompt has a place-name placeholder (chat.starter.
 *   cards.<id>.placeholder) for the user to type over, so it goes into the
 *   input box with the placeholder selected instead of being sent.
 */
type StarterAction = "send" | "fill";
type StarterKind = "analysis" | "explore";

interface StarterCard {
  id: string;
  icon: LucideIcon;
  kind: StarterKind;
  action: StarterAction;
}

const STARTER_CARDS: StarterCard[] = [
  { id: "overview", icon: ChartColumn, kind: "analysis", action: "send" },
  { id: "topProblems", icon: ListOrdered, kind: "analysis", action: "send" },
  { id: "compareDistricts", icon: GitCompareArrows, kind: "analysis", action: "send" },
  { id: "rootCauses", icon: Network, kind: "analysis", action: "send" },
  { id: "village", icon: MapPin, kind: "analysis", action: "fill" },
  { id: "area", icon: Map, kind: "analysis", action: "fill" },
  { id: "strengths", icon: Sprout, kind: "explore", action: "send" },
  { id: "water", icon: Droplets, kind: "explore", action: "send" },
];

export interface StarterPick {
  prompt: string;
  action: StarterAction;
  /** For "fill": the substring of `prompt` to select so the user types over it. */
  placeholder?: string;
}

interface StarterCardsProps {
  onPick: (pick: StarterPick) => void;
  disabled?: boolean;
}

export const StarterCards = ({ onPick, disabled = false }: StarterCardsProps) => {
  const { t } = useTranslation();

  const pick = (card: StarterCard) => {
    if (disabled) return;
    const base = `chat.starter.cards.${card.id}`;
    onPick({
      prompt: t(`${base}.prompt`),
      action: card.action,
      placeholder: card.action === "fill" ? t(`${base}.placeholder`) : undefined,
    });
  };

  return (
    <div className="min-h-full flex items-center justify-center px-4 py-8">
      <div className="w-full max-w-3xl">
        <div className="text-center mb-6">
          <div className="inline-flex items-center justify-center h-10 w-10 rounded-full bg-[#4bb09a]/15 text-[#3d9684] dark:text-[#6fd0ba] mb-3">
            <Sparkles className="h-5 w-5" />
          </div>
          <h2 className="text-2xl font-semibold mb-1 text-zinc-900 dark:text-zinc-200">
            {t("chat.greetingShort")}
          </h2>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            {t("chat.starter.subtitle")}
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {STARTER_CARDS.map((card) => {
            const Icon = card.icon;
            const base = `chat.starter.cards.${card.id}`;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => pick(card)}
                disabled={disabled}
                className="group text-left flex gap-3 items-start rounded-xl border p-3.5 transition-colors border-zinc-200 bg-white hover:border-[#4bb09a] hover:bg-[#4bb09a]/5 dark:border-zinc-700 dark:bg-zinc-800/60 dark:hover:border-[#4bb09a] dark:hover:bg-[#4bb09a]/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#4bb09a] disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <span
                  className={
                    "shrink-0 mt-0.5 inline-flex h-8 w-8 items-center justify-center rounded-lg " +
                    (card.kind === "analysis"
                      ? "bg-[#4bb09a]/15 text-[#3d9684] dark:text-[#6fd0ba]"
                      : "bg-zinc-100 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300")
                  }
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                      {t(`${base}.title`)}
                    </span>
                    {card.kind === "analysis" && (
                      <span className="text-[10px] uppercase tracking-wide font-semibold px-1.5 py-0.5 rounded bg-[#4bb09a]/15 text-[#3d9684] dark:text-[#6fd0ba]">
                        {t("chat.starter.analysisTag")}
                      </span>
                    )}
                  </span>
                  <span className="block mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                    {t(`${base}.description`)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <p className="mt-4 text-center text-xs text-zinc-500 dark:text-zinc-500">
          {t("chat.starter.hint")}
        </p>
      </div>
    </div>
  );
};
