import { useState, KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Send } from "lucide-react";
import { LaserBorder } from "@/components/ui/laser-border";

interface ChatInputProps {
  onSend: (message: string) => void;
  disabled?: boolean;
}

export const ChatInput = ({ onSend, disabled = false }: ChatInputProps) => {
  const { t } = useTranslation();
  const [input, setInput] = useState("");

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
          className="flex items-end gap-2 rounded-2xl overflow-visible bg-white dark:bg-zinc-800 transition-colors"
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
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("chat.input.placeholder")}
            rows={1}
            disabled={disabled}
            className="flex-1 resize-none px-4 py-1 bg-transparent focus:outline-none text-sm text-zinc-900 placeholder-zinc-400 dark:text-white dark:placeholder-zinc-500 max-h-32 overflow-y-auto disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ minHeight: "44px" }}
          />
          <Button
            onClick={handleSend}
            disabled={!input.trim() || disabled}
            className="m-1.5 h-9 w-9 rounded-xl bg-[#4bb09a] hover:bg-[#3d9684] disabled:bg-zinc-600 disabled:opacity-50"
            size="icon"
          >
            <Send className="h-4 w-4 text-white" />
          </Button>
        </div>
      </LaserBorder>

      <p className="text-xs mt-2 text-center text-zinc-500">
        {t("chat.input.hint")}
      </p>
    </div>
  );
};