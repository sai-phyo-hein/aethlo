import { useState, useEffect, useRef, KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Send, Square } from "lucide-react";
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
              <Button
                onClick={onStop}
                aria-label={t("chat.stop")}
                title={t("chat.stop")}
                className="h-8 w-8 rounded-lg bg-zinc-900 hover:bg-zinc-700 dark:bg-zinc-100 dark:hover:bg-zinc-300"
                size="icon"
              >
                <Square className="h-3.5 w-3.5 fill-current text-white dark:text-zinc-900" />
              </Button>
            ) : (
              <Button
                onClick={handleSend}
                aria-label={t("chat.send")}
                disabled={!input.trim() || disabled}
                className="h-8 w-8 rounded-lg bg-[#4bb09a] hover:bg-[#3d9684] disabled:bg-zinc-600 disabled:opacity-50"
                size="icon"
              >
                <Send className="h-4 w-4 text-white" />
              </Button>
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