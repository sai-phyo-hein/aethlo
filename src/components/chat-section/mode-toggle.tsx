import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageCircle, ClipboardList, AlertTriangle, ChevronDown, Check, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/store/useChatStore";
import type { ChatMode } from "@/types/plan";

const MODES: { mode: ChatMode; Icon: typeof MessageCircle }[] = [
  { mode: "ask", Icon: MessageCircle },
  { mode: "plan", Icon: ClipboardList },
  { mode: "edit", Icon: Sparkles },
];

const ICON_CLASS: Record<ChatMode, string> = {
  ask: "text-zinc-500",
  plan: "text-amber-500",
  edit: "text-violet-500",
};

/**
 * Ask / Plan picker: a small chip inside the chat input that opens a menu.
 *
 * Ask (default) is the normal step-by-step chat. Plan keeps that chat but
 * runs the full pipeline plus a planner on every turn, which costs much more,
 * so choosing Plan asks for confirmation first. Going back to Ask needs none.
 * Edit plan (only once there is a plan) changes the plan from a chat
 * instruction with one quick model call, so it needs no confirmation either.
 */
export const ModeToggle = ({ disabled = false }: { disabled?: boolean }) => {
  const { t } = useTranslation();
  const chatMode = useChatStore((s) => s.chatMode);
  const setChatMode = useChatStore((s) => s.setChatMode);
  const hasPlan = useChatStore((s) => !!s.plan);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const choose = (mode: ChatMode) => {
    setMenuOpen(false);
    if (mode === chatMode) return;
    if (mode === "plan") setConfirming(true);
    else setChatMode(mode);
  };

  // Close the menu on an outside click; Esc closes the menu or the dialog.
  useEffect(() => {
    if (!menuOpen && !confirming) return;
    const onDown = (e: MouseEvent) => {
      if (menuOpen && wrapRef.current && !wrapRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMenuOpen(false);
      setConfirming(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, confirming]);

  const current = MODES.find((m) => m.mode === chatMode) ?? MODES[0];
  const isPlan = chatMode === "plan";
  const isEdit = chatMode === "edit";

  return (
    <>
      <div ref={wrapRef} className="relative">
        <button
          type="button"
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`${t("mode.label")}: ${t(`mode.${chatMode}`)}`}
          title={isPlan ? t("mode.planActive") : isEdit ? t("mode.editHint") : t("mode.askHint")}
          onClick={() => setMenuOpen((o) => !o)}
          className={`flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            isPlan
              ? "text-amber-600 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-500/10"
              : isEdit
                ? "text-violet-600 hover:bg-violet-50 dark:text-violet-400 dark:hover:bg-violet-500/10"
                : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-700/60 dark:hover:text-zinc-100"
          }`}
        >
          <current.Icon className="h-3.5 w-3.5" />
          {t(`mode.${chatMode}`)}
          <ChevronDown className="h-3 w-3 opacity-60" />
        </button>

        {menuOpen && (
          <div
            role="menu"
            aria-label={t("mode.label")}
            className="absolute bottom-full left-0 z-30 mb-1.5 w-60 rounded-lg border border-zinc-200 bg-white p-1 shadow-lg dark:border-zinc-700 dark:bg-zinc-800"
          >
            {MODES.map(({ mode, Icon }) => (
              <button
                key={mode}
                type="button"
                role="menuitemradio"
                aria-checked={chatMode === mode}
                // Edit plan needs a plan to edit.
                disabled={mode === "edit" && !hasPlan}
                onClick={() => choose(mode)}
                className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent dark:hover:bg-zinc-700/60"
              >
                <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${ICON_CLASS[mode]}`} />
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-zinc-900 dark:text-zinc-100">{t(`mode.${mode}`)}</span>
                  <span className="block text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">
                    {t(mode === "edit" && !hasPlan ? "mode.editNeedsPlan" : `mode.${mode}Hint`)}
                  </span>
                </span>
                {chatMode === mode && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500" />}
              </button>
            ))}
          </div>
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
