import { Message, ThinkingStep } from "./index";
import { MessageFloatingToolbar } from "./message-floating-toolbar";
import { NODE_EMOJI, getCookingLabel, getCookingMessage, getCookingSummary } from "./cooking-thinking";
import { User, Bot, ChevronDown, ChevronUp, CheckCircle2, XCircle, Loader2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";

interface ChatMessageProps {
  message: Message;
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

export const ChatMessage = ({ message }: ChatMessageProps) => {
  const { t } = useTranslation();
  const isUser = message.role === "user";
  const [isHovered, setIsHovered] = useState(false);

  // Auto-collapse the thinking block once the real answer arrives — but stay
  // manually toggleable afterwards. Two arrival paths to cover, both handled
  // during render (no effect, so this stays off react-hooks/set-state-in-effect):
  //   1. The `response` chunk rewrites the message id (adopting the backend's
  //      chatTime as the DynamoDB range key), which REMOUNTS this component
  //      with content already set to the answer → handled by the initial state.
  //   2. The answer arrives without an id change (the error chunk, or a backend
  //      that omits chatTime) → handled by the state-diff below.
  // The diff only fires when content actually changes, so a manual
  // expand/collapse after the fact is never overridden.
  const isAnswered = !!message.content && message.content !== t("chat.processing");
  const [isThinkingExpanded, setIsThinkingExpanded] = useState(() => !isAnswered);
  const [prevContent, setPrevContent] = useState(message.content);
  if (message.content !== prevContent) {
    setPrevContent(message.content);
    if (isAnswered) setIsThinkingExpanded(false);
  }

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
        <span className="text-xs mt-1 px-2 text-zinc-500">
          {message.timestamp.toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}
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
