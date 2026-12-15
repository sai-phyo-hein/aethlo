import { useState, useEffect, useRef, KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp } from "lucide-react";
import { LaserBorder } from "@/components/ui/laser-border";
import { useChatStore } from "@/store/useChatStore";
import { ModeToggle } from "./mode-toggle";

/**
 * Text pushed into the input from outside (e.g. a starter card). `nonce`
 * changes on every push so picking the same card twice still refills it;
 * `select` is a substring to highlight so the user can type over it.
 */
export interface ChatInputPrefill {
  text: string;
  select?: string;
  nonce: number;
}

interface ChatInputProps {
  onSend: (message: string) => void;
  /** While a turn runs (disabled), the send button becomes Stop. */
  onStop?: () => void;
  disabled?: boolean;
  prefill?: ChatInputPrefill | null;
}

// Send takes the colour of the chat mode, like the mode picker's icon.
const SEND_STYLE = {
  ask: "bg-gradient-to-b from-[#5cc3ac] to-[#3d9684] shadow-sm shadow-[#3d9684]/30 focus-visible:ring-[#4bb09a]",
  plan: "bg-gradient-to-b from-amber-400 to-amber-600 shadow-sm shadow-amber-600/30 focus-visible:ring-amber-500",
  edit: "bg-gradient-to-b from-violet-400 to-violet-600 shadow-sm shadow-violet-600/30 focus-visible:ring-violet-500",
} as const;

export const ChatInput = ({ onSend, onStop, disabled = false, prefill }: ChatInputProps) => {
  const { t } = useTranslation();
  const [input, setInput] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Adopt a new prefill during render (React's "adjust state when a prop
  // changes" pattern), then focus/select once it is on screen.
  const [appliedNonce, setAppliedNonce] = useState<number | null>(null);
  if (prefill && prefill.nonce !== appliedNonce) {
    setAppliedNonce(prefill.nonce);
    setInput(prefill.text);
  }

  useEffect(() => {
    if (!prefill) return;
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const start = prefill.select ? prefill.text.indexOf(prefill.select) : -1;
      if (start >= 0) el.setSelectionRange(start, start + prefill.select!.length);
      else el.setSelectionRange(prefill.text.length, prefill.text.length);
    });
  }, [prefill]);
  const chatMode = useChatStore((s) => s.chatMode);
  const chatFocusRequest = useChatStore((s) => s.chatFocusRequest);

  // "Edit with AI" in the plan panel asks for the keyboard focus here.
  useEffect(() => {
    if (chatFocusRequest) textareaRef.current?.focus();
  }, [chatFocusRequest]);

  const handleSend = () => {
    if (input.trim() && !disabled) {
      onSend(input.trim());
      setInput("");
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="relative max-w-3xl mx-auto w-full">
      <LaserBorder active={disabled}>
        <div
          className="flex flex-col rounded-2xl overflow-visible bg-white dark:bg-zinc-800 transition-colors"
          style={{
            // When laser is active, use a thin neutral border so the glow
            // on the canvas above is clearly visible against it.
            // When inactive, show the normal teal focus-ring border via a
            // wrapper so focus-within still works.
            border: disabled
              ? "2px solid rgba(113,113,122,0.4)"   // subtle zinc, doesn't fight the glow
              : "2px solid rgb(212,212,216)",        // zinc-300 equivalent
          }}
        >
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              chatMode === "plan"
                ? t("mode.placeholder")
                : chatMode === "edit"
                  ? t("mode.editPlaceholder")
                  : t("chat.input.placeholder")
            }
            rows={1}
            disabled={disabled}
            className="w-full resize-none px-4 pt-3 pb-1 bg-transparent focus:outline-none text-sm text-zinc-900 placeholder-zinc-400 dark:text-white dark:placeholder-zinc-500 max-h-32 overflow-y-auto disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ minHeight: "40px" }}
          />
          {/* Footer: mode picker on the left, send on the right. */}
          <div className="flex items-center justify-between gap-2 px-2 pb-1.5">
            <ModeToggle disabled={disabled} />
            {disabled && onStop ? (
              <button
                type="button"
                onClick={onStop}
                aria-label={t("chat.stop")}
                title={t("chat.stop")}
                className="group relative grid h-9 w-9 shrink-0 place-items-center rounded-full bg-zinc-100 text-zinc-700 ring-1 ring-inset ring-zinc-200 transition-all duration-150 hover:bg-zinc-200 hover:text-zinc-900 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4bb09a] dark:bg-zinc-700/70 dark:text-zinc-200 dark:ring-zinc-600 dark:hover:bg-zinc-600 dark:hover:text-white"
              >
                {/* A thin arc circles the button while the answer is being made. */}
                <svg className="pointer-events-none absolute inset-0 h-9 w-9 animate-spin [animation-duration:1.4s]" viewBox="0 0 36 36" aria-hidden="true">
                  <circle cx="18" cy="18" r="16.5" fill="none" stroke="#4bb09a" strokeWidth="2" strokeLinecap="round" strokeDasharray="26 78" />
                </svg>
                <span className="h-3 w-3 rounded-[3px] bg-current transition-transform group-hover:scale-110" />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSend}
                aria-label={t("chat.send")}
                title={t("chat.send")}
                disabled={!input.trim() || disabled}
                className={`grid h-9 w-9 shrink-0 place-items-center rounded-full text-white transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-zinc-800 disabled:cursor-not-allowed disabled:bg-none disabled:bg-zinc-200 disabled:text-zinc-400 disabled:shadow-none dark:disabled:bg-zinc-700 dark:disabled:text-zinc-500 enabled:hover:-translate-y-px enabled:hover:shadow-md enabled:active:translate-y-0 enabled:active:scale-95 ${SEND_STYLE[chatMode]}`}
              >
                <ArrowUp className="h-[18px] w-[18px]" strokeWidth={2.5} />
              </button>
            )}
          </div>
        </div>
      </LaserBorder>

      <p className="text-xs mt-2 text-center text-zinc-500">
        {t("chat.input.hint")}
      </p>
    </div>
  );
};