import { useRef, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChatMessage } from "./chat-message";
import { ChatInput, type ChatInputPrefill } from "./chat-input";
import { StarterCards, type StarterPick } from "./starter-cards";
import { useChatStore, type Message } from "@/store/useChatStore";
import { callLambdaChatHandler, stopChat } from "@/services/lambda-chat";
import { EvidenceDialog } from "@/components/evidence-section";
import { PlanReopenButton } from "./plan-reopen-button";
import { isRetryPhrase, lastStoppedTurn } from "./retry";

// Message/ThinkingStep now live in the store (it owns the message list). Re-
// exported here so chat-message.tsx's `import { Message, ThinkingStep } from
// "./index"` keeps working unchanged.
export type { Message, ThinkingStep } from "@/store/useChatStore";

// Keep the history we send to the backend compact: only a recent window,
// metadata stripped, each message truncated. This bounds token cost while
// preserving enough context for the backend to resolve cross-turn references
// like "it", "that", or "the above".

export const ChatInterface = () => {
  const { t, i18n } = useTranslation();
  const messages = useChatStore((s) => s.messages);
  const setMessages = useChatStore((s) => s.setMessages);
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const isLoadingSession = useChatStore((s) => s.isLoadingSession);
  const refreshSessions = useChatStore((s) => s.refreshSessions);
  const chatProcessing = useChatStore((s) => s.chatProcessing);
  const setChatProcessing = useChatStore((s) => s.setChatProcessing);
  const setPlan = useChatStore((s) => s.setPlan);
  const setPlanStatus = useChatStore((s) => s.setPlanStatus);

  const currentAssistantMessageId = useRef<string | null>(null);
  // The turn in flight, for the Stop button.
  const runRef = useRef<{ ctrl: AbortController; requestId: string; sessionId: string; messageId: string } | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const [prefill, setPrefill] = useState<ChatInputPrefill | null>(null);

  // A chat with no user message yet (first visit, or right after "New Chat")
  // shows the starter cards instead of the lone greeting bubble.
  const showStarters = !messages.some((m) => m.role === "user");

  // Keep the greeting in sync with the selected language. The store seeds the
  // greeting with empty content (it has no i18n); this fills/updates it. The
  // greeting keeps id "1" for its lifetime, so it's safe to update in place.
  useEffect(() => {
    setMessages((prev) =>
      prev.map((m) => (m.id === "1" ? { ...m, content: t("chat.greeting") } : m))
    );
  }, [i18n.language, t, setMessages, currentSessionId]);

  // Scroll to bottom when messages change
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const handleSendMessage = async (typed: string) => {
    // Mode is read at send time: a turn keeps the mode it was sent in.
    let mode = useChatStore.getState().chatMode;
    let content = typed;
    // "retry" / "ลองใหม่" right after a stopped answer: the stopped turn was
    // never stored, so send its question again (in its own mode) instead of
    // the bare word.
    const stopped = lastStoppedTurn(useChatStore.getState().messages);
    if (stopped && isRetryPhrase(typed)) {
      content = stopped.question;
      mode = stopped.mode === "edit" && !useChatStore.getState().plan ? "ask" : stopped.mode;
    }
    const sessionId = currentSessionId;
    // Plan chunks only apply if the user is still on the session they came from.
    const stillOnSession = () => useChatStore.getState().currentSessionId === sessionId;

    // Add user message
    const newMessage: Message = {
      id: Date.now().toString(),
      content,
      role: "user",
      timestamp: new Date(),
      ...(mode !== "ask" ? { mode } : {}),
    };
    setMessages((prev) => [...prev, newMessage]);
    setChatProcessing(true);

    // Create placeholder assistant message
    const assistantMessageId = (Date.now() + 1).toString();
    currentAssistantMessageId.current = assistantMessageId;

    const assistantMessage: Message = {
      id: assistantMessageId,
      content: t("chat.processing"),
      role: "assistant",
      timestamp: new Date(),
      thinkingSteps: [],
      ...(mode !== "ask" ? { mode } : {}),
    };
    setMessages((prev) => [...prev, assistantMessage]);

    const ctrl = new AbortController();
    const run = { ctrl, requestId: assistantMessageId, sessionId, messageId: assistantMessageId };
    runRef.current = run;

    try {
      await callLambdaChatHandler(
        {
          message: content,
          // Prior turns (compact) — current message goes in `message` above.
          // `messages` here is the state before this turn is appended, which
          // is exactly the prior conversation we want.
          requestId: assistantMessageId,
          chatSessionId: currentSessionId,
          mode,
          // Plan and Edit revise the plan on screen, hand edits included.
          ...(mode !== "ask" && useChatStore.getState().plan ? { plan: useChatStore.getState().plan } : {}),
        },
        (chunk) => {
          // Plan-mode chunks (after the response chunk) drive the plan panel.
          if (chunk.type === "plan_start" || chunk.type === "plan" || chunk.type === "plan_error") {
            if (!stillOnSession()) return;
            if (chunk.type === "plan_start") setPlanStatus("drafting");
            else if (chunk.type === "plan_error") setPlanStatus("error");
            else {
              if (ctrl.signal.aborted) return;
              setPlan(chunk.plan, chunk.chatTime);
              // The response chunk already renamed the message to chatTime.
              setMessages((prev) =>
                prev.map((m) => (m.id === chunk.chatTime ? { ...m, hasPlan: true } : m))
              );
            }
            return;
          }

          setMessages((prev) =>
            prev.map((msg) => {
              if (msg.id !== assistantMessageId) return msg;

              switch (chunk.type) {
                case "node_start":
                  // Stream when a node starts (orchestrator, workers, synthesizer)
                  return {
                    ...msg,
                    thinkingSteps: [
                      ...(msg.thinkingSteps || []),
                      {
                        step: chunk.node || "unknown",
                        message: chunk.message,
                        timestamp: new Date(),
                        status: "running",
                        details: chunk.details,
                      },
                    ],
                  };

                case "node_progress":
                  // Stream progress updates from a node
                  const existingSteps = msg.thinkingSteps || [];
                  const nodeIndex = existingSteps.findIndex(
                    s => s.step === chunk.node && s.status === "running"
                  );

                  if (nodeIndex >= 0) {
                    // Update existing step
                    const updatedSteps = [...existingSteps];
                    updatedSteps[nodeIndex] = {
                      ...updatedSteps[nodeIndex],
                      message: chunk.message,
                      details: chunk.details,
                    };
                    return { ...msg, thinkingSteps: updatedSteps };
                  } else {
                    // Add new progress step
                    return {
                      ...msg,
                      thinkingSteps: [
                        ...existingSteps,
                        {
                          step: chunk.node || "progress",
                          message: chunk.message,
                          timestamp: new Date(),
                          status: "running",
                          details: chunk.details,
                        },
                      ],
                    };
                  }

                case "node_complete":
                  // Mark a node as complete
                  return {
                    ...msg,
                    thinkingSteps: (msg.thinkingSteps || []).map(s =>
                      s.step === chunk.node && s.status === "running"
                        ? { ...s, status: "complete", message: chunk.message, details: chunk.details }
                        : s
                    ),
                  };

                case "thinking":
                  return {
                    ...msg,
                    thinkingSteps: [
                      ...(msg.thinkingSteps || []),
                      { step: "thinking", message: "Thinking...", timestamp: new Date(), status: "running" },
                    ],
                  };

                case "processing":
                  return msg;

                case "response":
                  // Later chunks (plan) and Stop find the message by its new id.
                  if (chunk.chatTime) run.messageId = chunk.chatTime;
                  return {
                    ...msg,
                    // Adopt the backend's chatTime as this message's stable id
                    // (it's the DynamoDB range key + S3 key for this turn — the
                    // backend echoes it on the response chunk). Falls back to the
                    // placeholder id if an older backend omits it.
                    id: chunk.chatTime ?? msg.id,
                    content: chunk.data?.answer || msg.content,
                    synthesisQuality: chunk.data?.synthesisQuality,
                    suggestions: Array.isArray(chunk.data?.suggestions)
                      ? chunk.data.suggestions.filter((x: unknown) => typeof x === "string" && x.trim()).slice(0, 4)
                      : undefined,
                    isFollowupQuery: chunk.data?.metadata?.isFollowupQuery,
                    skippedRetrieval: chunk.data?.metadata?.skippedRetrieval,
                    executionTimeSeconds: chunk.data?.metadata?.executionTimeSeconds,
                    thinkingSteps: (msg.thinkingSteps || []).map(s => ({ ...s, status: "complete" })),
                  };

                case "error":
                  return { ...msg, content: chunk.message || "An error occurred." };

                default:
                  return msg;
              }
            })
          );
        },
        ctrl.signal
      );

    } catch (error) {
      console.error("Error calling Lambda:", error);
      setChatProcessing(false);
      currentAssistantMessageId.current = null;
    } finally {
      if (runRef.current === run) runRef.current = null;
      setChatProcessing(false);
      // Stream ended (or failed) mid-draft: the plan never came. A stop is
      // not a failure: handleStop already put the panel back.
      if (!ctrl.signal.aborted && stillOnSession() && useChatStore.getState().planStatus === "drafting") setPlanStatus("error");
      // The backend persists the turn at the end of the stream; refetch so the
      // new/updated session appears in the sidebar. DynamoDB reads are
      // eventually consistent, so it may take ~1s to show up.
      refreshSessions();
    }
  };

  /**
   * Stop: drop the stream now, and ask the backend to halt after the step in
   * progress (it then does not store the turn). The steps still running are
   * marked stopped, and any answer that already arrived stays.
   */
  const handleStop = () => {
    const run = runRef.current;
    if (!run) return;
    runRef.current = null;
    run.ctrl.abort();
    void stopChat(run.sessionId, run.requestId);
    const processing = t("chat.processing");
    setMessages((prev) =>
      prev.map((m) =>
        m.id === run.messageId
          ? {
              ...m,
              stopped: true,
              content: !m.content || m.content === processing ? t("chat.stoppedBody") : m.content,
              thinkingSteps: (m.thinkingSteps || []).map((s) => (s.status === "running" ? { ...s, status: "stopped" as const } : s)),
            }
          : m
      )
    );
    if (useChatStore.getState().currentSessionId === run.sessionId && useChatStore.getState().planStatus === "drafting") {
      setPlanStatus("idle");
    }
    setChatProcessing(false);
  };

  const handleStarterPick = (pick: StarterPick) => {
    if (pick.action === "send") {
      handleSendMessage(pick.prompt);
    } else {
      setPrefill({ text: pick.prompt, select: pick.placeholder, nonce: Date.now() });
    }
  };

  return (
    <div className="flex flex-col h-full w-full">
      {/* Messages area - full width so the scrollbar hugs the section's right edge */}
      <div className="flex-1 overflow-y-auto [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-zinc-300/60 dark:[&::-webkit-scrollbar-thumb]:bg-zinc-700/60 hover:[&::-webkit-scrollbar-thumb]:bg-zinc-400/70 dark:hover:[&::-webkit-scrollbar-thumb]:bg-zinc-600/70">
        {isLoadingSession ? (
          <div className="flex items-center justify-center h-full">
            <p className="text-sm text-zinc-500 dark:text-zinc-400">{t("chat.processing")}</p>
          </div>
        ) : showStarters ? (
          <StarterCards onPick={handleStarterPick} disabled={chatProcessing} />
        ) : (
          <div className="max-w-4xl mx-auto w-full px-4 py-6 space-y-6">
            {messages.map((message) => {
              return (
                <ChatMessage
                  key={message.id}
                  message={message}
                  // Only the latest stopped answer offers Retry.
                  onRetry={
                    !chatProcessing && message.id === lastStoppedTurn(messages)?.answerId
                      ? () => handleSendMessage("retry")
                      : undefined
                  }
                  // Suggestions are clickable only under the latest answer.
                  onSuggestion={
                    !chatProcessing && message.id === messages[messages.length - 1]?.id
                      ? (q) => handleSendMessage(q)
                      : undefined
                  }
                />
              );
            })}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Input area - pinned at bottom, outside the scroll container */}
      <div className="border-t px-3 py-3 sm:px-4 sm:py-4 border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
        <div className="max-w-4xl mx-auto">
          <PlanReopenButton />
          <ChatInput onSend={handleSendMessage} onStop={handleStop} disabled={chatProcessing} prefill={prefill} />
        </div>
      </div>

      {/* Evidence dialog — fixed overlay; renders null when closed. */}
      <EvidenceDialog />
    </div>
  );
};