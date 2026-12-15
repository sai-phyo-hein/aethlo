import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageCircle, ClipboardList, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/store/useChatStore";
import type { ChatMode } from "@/types/plan";

/**
 * Ask / Plan switch above the chat input.
 *
 * Ask (default) is the normal step-by-step chat. Plan keeps that chat but
 * runs the full pipeline plus a planner on every turn, which costs much more,
 * so switching to Plan asks for confirmation first. Switching back to Ask
 * needs no confirmation.
 */
export const ModeToggle = ({ disabled = false }: { disabled?: boolean }) => {
  const { t } = useTranslation();
  const chatMode = useChatStore((s) => s.chatMode);
  const setChatMode = useChatStore((s) => s.setChatMode);
  const [confirming, setConfirming] = useState(false);

  const choose = (mode: ChatMode) => {
    if (disabled || mode === chatMode) return;
    if (mode === "plan") setConfirming(true);
    else setChatMode("ask");
  };

  // Esc cancels the confirmation.
  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConfirming(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming]);

  const segment = (mode: ChatMode, Icon: typeof MessageCircle, label: string, hint: string) => {
    const active = chatMode === mode;
    return (
      <button
        type="button"
        role="radio"
        aria-checked={active}
        title={hint}
        disabled={disabled}
        onClick={() => choose(mode)}
        className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
          active
            ? mode === "plan"
              ? "bg-amber-500 text-white shadow-sm"
              : "bg-[#4bb09a] text-white shadow-sm"
            : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
        }`}
      >
        <Icon className="h-3.5 w-3.5" />
        {label}
      </button>
    );
  };

  return (
    <>
      <div className="flex items-center gap-2">
        <div
          role="radiogroup"
          aria-label={t("mode.label")}
          className="inline-flex items-center gap-0.5 rounded-full border border-zinc-200 bg-zinc-50 p-0.5 dark:border-zinc-700 dark:bg-zinc-800"
        >
          {segment("ask", MessageCircle, t("mode.ask"), t("mode.askHint"))}
          {segment("plan", ClipboardList, t("mode.plan"), t("mode.planHint"))}
        </div>
        {chatMode === "plan" && (
          <span className="text-xs text-amber-600 dark:text-amber-400">{t("mode.planActive")}</span>
        )}
      </div>

      {confirming && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setConfirming(false)}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="plan-confirm-title"
            className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white p-6 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-100 dark:bg-amber-500/20">
                <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
              </div>
              <div>
                <h2 id="plan-confirm-title" className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                  {t("mode.confirm.title")}
                </h2>
                <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{t("mode.confirm.body")}</p>
                <p className="mt-2 text-sm font-medium text-amber-700 dark:text-amber-400">
                  {t("mode.confirm.credit")}
                </p>
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-2">
              <Button variant="ghost" className="text-zinc-700 dark:text-zinc-300" onClick={() => setConfirming(false)} autoFocus>
                {t("mode.confirm.cancel")}
              </Button>
              <Button
                className="bg-amber-500 text-white hover:bg-amber-600"
                onClick={() => {
                  setChatMode("plan");
                  setConfirming(false);
                }}
              >
                {t("mode.confirm.ok")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
