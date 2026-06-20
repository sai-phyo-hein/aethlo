import { Message, ThinkingStep } from "./index";
import { User, Bot, ChevronDown, ChevronUp, CheckCircle2, XCircle, Loader2, FileQuestionMark } from "lucide-react";
import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { useChatStore } from "@/store/useChatStore";

interface ChatMessageProps {
  message: Message;
}

const ThinkingStepItem = ({ step }: { step: ThinkingStep }) => {
  const [isExpanded, setIsExpanded] = useState(false);
  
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

  const getNodeLabel = (stepName: string) => {
    // Capitalize and format node names
    const labels: Record<string, string> = {
      preprocessor: "🔍 Preprocessor",
      orchestrator: "🎯 Orchestrator",
      workers: "⚙️  Workers",
      synthesizer: "📝 Synthesizer",
    };
    return labels[stepName] || stepName;
  };

  return (
    <div className="mb-1.5">
      <div className="flex items-center gap-2">
        {getStatusIcon()}
        <span className="text-xs text-zinc-700 dark:text-zinc-300 flex-1">
          <strong>{getNodeLabel(step.step)}:</strong> {step.message}
        </span>
        {step.details && (
          <button
            onClick={() => setIsExpanded(!isExpanded)}
            className="text-xs text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300"
          >
            {isExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
        )}
      </div>
      {isExpanded && step.details && (
        <div className="mt-1 ml-5 p-2 bg-zinc-100 dark:bg-zinc-800 rounded text-xs font-mono text-zinc-600 dark:text-zinc-400 overflow-auto max-h-40">
          <pre>{JSON.stringify(step.details, null, 2)}</pre>
        </div>
      )}
    </div>
  );
};

export const ChatMessage = ({ message }: ChatMessageProps) => {
  const { t } = useTranslation();
  const openEvidence = useChatStore((s) => s.openEvidence);
  const isUser = message.role === "user";
  const [isThinkingExpanded, setIsThinkingExpanded] = useState(true); // Auto-expand for streaming

  // Auto-collapse thinking block when the final answer arrives
  useEffect(() => {
    if (message.content && message.content !== t("chat.processing")) {
      setIsThinkingExpanded(false);
    }
  }, [message.content, t]);

  return (
    <div className={`flex gap-4 ${isUser ? "justify-end" : "justify-start"}`}>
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
              <span className="font-medium">Thinking</span>
              {message.thinkingSteps && message.thinkingSteps.length > 0 && (
                <span className="text-zinc-500 dark:text-zinc-500">
                  ({message.thinkingSteps.length} steps)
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
          {/* Floating "view evidence" button pinned to the bubble's top-right
              corner, outside it. Assistant messages only, and only once the
              turn is done — content is the "Processing…" placeholder throughout
              streaming and only becomes the real answer on the final response
              chunk, so this is false during generation. Excludes the greeting
              (id "1"). Opens the EvidenceDialog (message.id === chatTime is the
              S3 key segment for this turn's aggregated file). */}
          {!isUser &&
            message.content &&
            message.content !== t("chat.processing") &&
            message.id !== "1" && (
            <button
              type="button"
              onClick={() => openEvidence(message.id)}
              aria-label={t("evidence.title")}
              title={t("evidence.title")}
              className="absolute -top-2 -right-2 flex items-center justify-center h-5 w-5 text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-100 bg-white dark:bg-zinc-900 rounded-full border border-zinc-200 dark:border-zinc-700 shadow-sm transition-colors"
            >
              <FileQuestionMark className="h-4 w-4" />
            </button>
          )}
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
