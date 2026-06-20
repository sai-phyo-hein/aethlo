import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FileQuestionMark, Copy, Download, Check } from "lucide-react";
import { useChatStore } from "@/store/useChatStore";
import { Message } from "./index";

interface MessageFloatingToolbarProps {
  message: Message;
  messageType: Message["role"];
}

/**
 * MessageFloatingToolbar
 *
 * The action group that floats above a message's bubble. For assistant turns
 * it's [Evidence | Copy | Download]; for user messages (messageType === "user")
 * it's just [Copy]. Visibility (hover + completed-turn gating) is decided by
 * the parent — this is only rendered when those hold — so it stays purely
 * about the actions:
 *  - Evidence: opens the EvidenceDialog for this turn (message.id === chatTime,
 *    the S3 key segment for the turn's aggregated file). Assistant only.
 *  - Copy: copies message.content to the clipboard; the icon flips to a check
 *    for ~1.5s.
 *  - Download: saves message.content as message-<id>.md. Assistant only.
 */
export const MessageFloatingToolbar = ({
  message,
  messageType,
}: MessageFloatingToolbarProps) => {
  const { t } = useTranslation();
  const openEvidence = useChatStore((s) => s.openEvidence);
  const [copied, setCopied] = useState(false);
  const isUserMessage = messageType === "user";

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable — silently ignore */
    }
  };

  const handleDownload = () => {
    const blob = new Blob([message.content], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `message-${message.id}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const buttonClass =
    "flex items-center justify-center h-5 w-5 text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors";

  return (
    <div className="mb-1 flex items-center divide-x divide-zinc-200 dark:divide-zinc-700 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-sm overflow-hidden">
      {!isUserMessage && (
        <button
          type="button"
          onClick={() => openEvidence(message.id)}
          aria-label={t("evidence.title")}
          title={t("evidence.title")}
          className={buttonClass}
        >
          <FileQuestionMark className="h-4 w-4" />
        </button>
      )}
      <button
        type="button"
        onClick={handleCopy}
        aria-label={copied ? t("chat.copied") : t("chat.copy")}
        title={t("chat.copy")}
        className={buttonClass}
      >
        {copied ? (
          <Check className="h-4 w-4 text-green-600 dark:text-green-400" />
        ) : (
          <Copy className="h-4 w-4" />
        )}
      </button>
      {!isUserMessage && (
        <button
          type="button"
          onClick={handleDownload}
          aria-label={t("chat.download")}
          title={t("chat.download")}
          className={buttonClass}
        >
          <Download className="h-4 w-4" />
        </button>
      )}
    </div>
  );
};
