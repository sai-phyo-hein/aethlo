import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { useChatStore } from "@/store/useChatStore";
import { fetchEvidence } from "@/services/lambda-chat";

/**
 * EvidenceDialog
 *
 * Opens (store-driven) when the FileQuestionMark badge on a completed
 * assistant message is clicked. Fetches that turn's aggregated-retrieval
 * markdown from S3 — the file the aggregator uploaded at
 * {AGGREGATED_RESULTS_BUCKET}/{chatSessionId}/{chatTime}.md (via the
 * ChatHistory `evidence` action) — and renders it.
 *
 * `chatTime` IS the assistant message's id: chat-section's response handler
 * sets the live id = chatTime, and turnsToMessages sets the loaded-history
 * id = chatTime too. So the message id passes straight through as the S3
 * key's chatTime segment.
 *
 * The last 3 fetched files are cached (LRU, keyed by S3 key) at module scope
 * so re-opening the same message — or flipping between a few — never re-hits
 * the backend.
 */

const EVIDENCE_CACHE_MAX = 3;
// Module-level so the cache survives dialog open/close. Map preserves insertion
// order, which we exploit for a tiny LRU: touch = delete+re-set (moves to end);
// evict from the front when over capacity.
const evidenceCache = new Map<string, string>();

function cacheGet(key: string): string | undefined {
  const v = evidenceCache.get(key);
  if (v !== undefined) {
    evidenceCache.delete(key);
    evidenceCache.set(key, v); // mark most-recently-used
  }
  return v;
}

function cacheSet(key: string, value: string): void {
  if (evidenceCache.has(key)) evidenceCache.delete(key);
  evidenceCache.set(key, value);
  while (evidenceCache.size > EVIDENCE_CACHE_MAX) {
    const oldest = evidenceCache.keys().next().value;
    if (oldest === undefined) break;
    evidenceCache.delete(oldest);
  }
}

export const EvidenceDialog = () => {
  const { t } = useTranslation();
  const messageId = useChatStore((s) => s.evidenceMessageId); // === chatTime
  const chatSessionId = useChatStore((s) => s.currentSessionId);
  const closeEvidence = useChatStore((s) => s.closeEvidence);

  const [content, setContent] = useState<string | null>(null); // null = fetching
  const [error, setError] = useState<{ status?: number; message: string } | null>(
    null
  );

  const open = !!messageId;

  // Fetch on open (or on switching to a different message). Cache hits resolve
  // synchronously without a loading flicker.
  useEffect(() => {
    if (!messageId || !chatSessionId) return;
    const s3Key = `${chatSessionId}/${messageId}`;

    const cached = cacheGet(s3Key);
    if (cached !== undefined) {
      setContent(cached);
      setError(null);
      return;
    }

    setContent(null);
    setError(null);
    let cancelled = false;
    fetchEvidence(chatSessionId, messageId)
      .then((md) => {
        if (cancelled) return;
        cacheSet(s3Key, md);
        setContent(md);
      })
      .catch((e: Error & { status?: number }) => {
        if (cancelled) return;
        setError({ status: e?.status, message: String(e?.message ?? e) });
      });
    return () => {
      cancelled = true;
    };
  }, [messageId, chatSessionId]);

  // Esc to close.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeEvidence();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, closeEvidence]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={closeEvidence}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("evidence.title")}
        className="flex flex-col bg-white dark:bg-zinc-900 rounded-2xl shadow-2xl border border-zinc-200 dark:border-zinc-700 overflow-hidden h-[70vh] w-[60vw]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header — separated from the content below by a line (border-b). */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-200 dark:border-zinc-700 shrink-0">
          <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
            {t("evidence.title")}
          </h2>
          <button
            type="button"
            onClick={closeEvidence}
            aria-label={t("evidence.close")}
            className="text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200 transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Content — scrollable; fills the remaining height (flex-1). Scrollbar
            styled to match the chat-section message area (thin, translucent). */}
        <div className="flex-1 overflow-y-auto px-5 py-4 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-zinc-300/60 dark:[&::-webkit-scrollbar-thumb]:bg-zinc-700/60 hover:[&::-webkit-scrollbar-thumb]:bg-zinc-400/70 dark:hover:[&::-webkit-scrollbar-thumb]:bg-zinc-600/70">
          {error ? (
            <div className="flex items-center justify-center h-full">
              <p className="text-sm text-center text-zinc-500 dark:text-zinc-400">
                {error.status === 404
                  ? t("evidence.notFound")
                  : `${t("evidence.error")}: ${error.message}`}
              </p>
            </div>
          ) : content === null ? (
            <div className="flex items-center justify-center h-full">
              <Loader2 className="h-6 w-6 text-zinc-400 animate-spin" />
            </div>
          ) : (
            <div className="text-sm leading-relaxed break-words chat-markdown text-zinc-800 dark:text-zinc-200">
              {/* Strip HTML-comment lines (e.g. `<!-- AGENT: ... -->`) so they
                  aren't rendered. `m` makes ^ match each line start; `\n?`
                  removes the whole line (not just its contents). */}
              <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>
                {content.replace(/^[ \t]*<!--.*\n?/gm, "")}
              </ReactMarkdown>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
