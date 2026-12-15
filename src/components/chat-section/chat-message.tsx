import { Message, ThinkingStep } from "./index";
import { MessageFloatingToolbar } from "./message-floating-toolbar";
import { NODE_EMOJI, getCookingLabel, getCookingMessage, getCookingSummary } from "./cooking-thinking";
import { CornerDownRight, User, Bot, ChevronDown, ChevronUp, CheckCircle2, XCircle, Loader2, ClipboardList, CircleStop, RotateCcw } from "lucide-react";
import { useChatStore } from "@/store/useChatStore";
import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";

interface ChatMessageProps {
  message: Message;
  /** Stopped answers: send the stopped question again. */
  onRetry?: () => void;
  /** Latest answer only: ask one of its suggested follow-ups. */
  onSuggestion?: (question: string) => void;
}

const ThinkingStepItem = ({ step }: { step: ThinkingStep }) => {
  const { t } = useTranslation();
  const [isExpanded, setIsExpanded] = useState(false);

  const label = getCookingLabel(step, t);
  const message = getCookingMessage(step, t);
  const summary = getCookingSummary(step, t);

  const getStatusIcon = () => {
    switch (step.status) {
      case 'complete':
        return <CheckCircle2 className="h-3 w-3 text-green-600 dark:text-green-400" />;
      case 'error':
        return <XCircle className="h-3 w-3 text-red-600 dark:text-red-400" />;
      case 'stopped':
        return <CircleStop className="h-3 w-3 text-zinc-400" />;
      case 'running':
      default:
        return <Loader2 className="h-3 w-3 text-blue-600 dark:text-blue-400 animate-spin" />;
    }
  };

  return (
    <div className="mb-1.5">
      <div className="flex items-center gap-2">
        {getStatusIcon()}
        <span className="text-xs text-zinc-700 dark:text-zinc-300 flex-1">
          <strong>{label ? `${NODE_EMOJI[step.step]} ${label}` : step.step}</strong>
          <span className="text-zinc-500 dark:text-zinc-500"> — {message}</span>
        </span>
        {summary && (
          <button
            onClick={() => setIsExpanded(!isExpanded)}
            className="text-xs text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300"
            aria-label={isExpanded ? t("cooking.header.hideDetails") : t("cooking.header.showDetails")}
          >
            {isExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
        )}
      </div>
      {isExpanded && summary && (
        <div className="mt-1 ml-5 p-2 bg-zinc-100 dark:bg-zinc-800 rounded text-xs text-zinc-600 dark:text-zinc-400 whitespace-pre-wrap">
          {summary}
        </div>
      )}
    </div>
  );
};

export const ChatMessage = ({ message, onRetry, onSuggestion }: ChatMessageProps) => {
  const { t } = useTranslation();
  const isUser = message.role === "user";
  const [isHovered, setIsHovered] = useState(false);
  const setPlanOpen = useChatStore((s) => s.setPlanOpen);

  // Auto-collapse the thinking block once the real answer arrives, but stay
  // manually toggleable afterwards. A `useEffect` keyed on isAnswered is the
  // single mechanism that catches every arrival path — the `response` chunk
  // that rewrites the message id (a remount), the error chunk, and a backend
  // that streams the answer without an id change. The lazy initial state
  // mirrors it so a remount doesn't flash expanded. Calling setState inside
  // the effect trips react-hooks/set-state-in-effect, so we silence that rule
  // at the offending line on purpose — this is exactly the collapse we want.
  const isAnswered = !!message.content && message.content !== t("chat.processing");
  const [isThinkingExpanded, setIsThinkingExpanded] = useState(() => !isAnswered);

  useEffect(() => {
    if (isAnswered) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setIsThinkingExpanded(false);
    }
  }, [isAnswered]);

  // Toolbar shows while the message is hovered and has real content. It renders
  // for both roles — the toolbar itself hides Evidence/Download for user
  // messages, showing only Copy. The "Processing…" streaming placeholder and
  // the greeting (id "1") are excluded.
  const showActions =
    isHovered &&
    !!message.content &&
    message.content !== t("chat.processing") &&
    message.id !== "1";

  return (
    <div
      className={`flex gap-4 ${isUser ? "justify-end" : "justify-start"}`}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      {!isUser && (
        <div className="flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center bg-[#4bb09a]">
          <Bot className="h-5 w-5 text-white" />
        </div>
      )}

      <div className={`flex flex-col max-w-[70%] ${isUser ? "items-end" : "items-start"}`}>
        {/* Thinking logs - only show for assistant messages */}
        {!isUser && (message.thinking || (message.thinkingSteps && message.thinkingSteps.length > 0)) && (
          <div className="w-full mb-2">
            <button
              onClick={() => setIsThinkingExpanded(!isThinkingExpanded)}
              className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200 transition-colors"
            >
              {isThinkingExpanded ? (
                <ChevronUp className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
              <span className="font-medium">{t("cooking.header.thinking")}</span>
              {message.thinkingSteps && message.thinkingSteps.length > 0 && (
                <span className="text-zinc-500 dark:text-zinc-500">
                  {t("cooking.header.steps", { count: message.thinkingSteps.length })}
                </span>
              )}
            </button>
            {isThinkingExpanded && (
              <div className="mt-2 rounded-lg px-3 py-2 bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700">
                {message.thinkingSteps && message.thinkingSteps.length > 0 ? (
                  <div className="space-y-1">
                    {message.thinkingSteps.map((step, idx) => (
                      <ThinkingStepItem key={idx} step={step} />
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-zinc-700 dark:text-zinc-300 leading-relaxed whitespace-pre-wrap break-words font-mono">
                    {message.thinking}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <div className="relative">
          {/* Floating action toolbar — absolutely positioned above the bubble so
              revealing it on hover doesn't shift the message. Assistant turns get
              Evidence/Copy/Download; user messages get Copy only. */}
          {showActions && (
            <div className="absolute bottom-full right-2">
              <MessageFloatingToolbar message={message} messageType={message.role} />
            </div>
          )}
          <div
            className={`rounded-2xl px-4 py-3 ${
              isUser
                ? "bg-[#4bb09a] text-white"
                : "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
            }`}
          >
            <div className="text-sm leading-relaxed break-words chat-markdown">
              <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>{message.content}</ReactMarkdown>
            </div>
          </div>
        </div>
        {!isUser && onSuggestion && message.suggestions && message.suggestions.length > 0 && (
          <div className="mt-2 flex flex-col items-start gap-1.5" aria-label={t("chat.suggestions")}>
            {message.suggestions.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => onSuggestion(q)}
                className="group flex max-w-full items-start gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-left text-[13px] leading-snug text-zinc-700 shadow-sm transition-all hover:-translate-y-px hover:border-[#4bb09a]/60 hover:text-zinc-900 hover:shadow active:translate-y-0 dark:border-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-200 dark:hover:border-[#4bb09a]/60 dark:hover:text-white"
              >
                <CornerDownRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#4bb09a] transition-transform group-hover:translate-x-0.5" />
                <span className="min-w-0">{q}</span>
              </button>
            ))}
          </div>
        )}
        <span className="text-xs mt-1 px-2 text-zinc-500 flex items-center gap-2">
          {message.mode === "plan" && (
            <span className="rounded-full bg-amber-100 px-1.5 py-px text-[10px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
              {t("mode.plan")}
            </span>
          )}
          {message.stopped && (
            <span className="flex items-center gap-1 rounded-full bg-zinc-100 px-1.5 py-px text-[10px] font-medium text-zinc-600 dark:bg-zinc-700/60 dark:text-zinc-300">
              <CircleStop className="h-2.5 w-2.5" />
              {t("chat.stopped")}
            </span>
          )}
          {message.stopped && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="flex items-center gap-1 font-medium text-[#3d9684] hover:underline dark:text-[#6fd1bb]"
            >
              <RotateCcw className="h-3 w-3" />
              {t("chat.retry")}
            </button>
          )}
          {message.mode === "edit" && (
            <span className="rounded-full bg-violet-100 px-1.5 py-px text-[10px] font-medium text-violet-700 dark:bg-violet-500/15 dark:text-violet-300">
              {t("mode.edit")}
            </span>
          )}
          {message.timestamp.toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}
          {message.hasPlan && (
            <button
              type="button"
              onClick={() => setPlanOpen(true)}
              className="flex items-center gap-1 text-amber-600 hover:underline dark:text-amber-400"
            >
              <ClipboardList className="h-3 w-3" />
              {t("plan.view")}
            </button>
          )}
        </span>
      </div>

      {isUser && (
        <div className="flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center bg-zinc-300 dark:bg-zinc-700">
          <User className="h-5 w-5 text-zinc-700 dark:text-zinc-300" />
        </div>
      )}
    </div>
  );
};
