import { useState, useRef, useEffect } from "react";
import { ChatMessage } from "./chat-message";
import { ChatInput } from "./chat-input";
import { useChatStore } from "@/store/useChatStore";
import { callLambdaChatHandler } from "@/services/lambda-chat";

export interface Message {
  id: string;
  content: string;
  role: "user" | "assistant";
  timestamp: Date;
  thinking?: string;
  thinkingSteps?: ThinkingStep[];
}

export interface ThinkingStep {
  step: string;
  message: string;
  timestamp: Date;
  details?: any;
  status?: 'running' | 'complete' | 'error';
}

export const ChatInterface = () => {
  const [messages, setMessages] = useState<Message[]>([
    {
      id: "1",
      content: "Hello! How can I help you today?",
      role: "assistant",
      timestamp: new Date(),
    },
  ]);
  const { chatProcessing } = useChatStore();
  const { setChatProcessing } = useChatStore();

  const currentAssistantMessageId = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Scroll to bottom when messages change
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const handleSendMessage = async (content: string) => {
    // Add user message
    const newMessage: Message = {
      id: Date.now().toString(),
      content,
      role: "user",
      timestamp: new Date(),
    };
    setMessages((prev) => [...prev, newMessage]);
    setChatProcessing(true);

    // Create placeholder assistant message
    const assistantMessageId = (Date.now() + 1).toString();
    currentAssistantMessageId.current = assistantMessageId;
    
    const assistantMessage: Message = {
      id: assistantMessageId,
      content: "Processing...",
      role: "assistant",
      timestamp: new Date(),
      thinkingSteps: [],
    };
    setMessages((prev) => [...prev, assistantMessage]);

    try {
      await callLambdaChatHandler(
        {
          message: content,
          requestId: assistantMessageId,
        },
        (chunk) => {
          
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
                  return {
                    ...msg,
                    thinkingSteps: [
                      ...(msg.thinkingSteps || []),
                      { step: "processing", message: "Processing...", timestamp: new Date(), status: "running" },
                    ],
                  };

                case "response":
                  return {
                    ...msg,
                    content: chunk.data?.answer || chunk.data?.message || msg.content,
                    thinkingSteps: (msg.thinkingSteps || []).map(s => ({ ...s, status: "complete" })),
                  };

                case "error":
                  return { ...msg, content: chunk.message || "An error occurred." };

                default:
                  return msg;
              }
            })
          );
        }
      );

    } catch (error) {
      console.error("Error calling Lambda:", error);
      setChatProcessing(false);
      currentAssistantMessageId.current = null;
    } finally {
      setChatProcessing(false);
    }
  };

  return (
    <div className="flex flex-col h-full max-w-4xl mx-auto w-full relative">
      {/* Messages area */}
      <div className="flex-1 overflow-y-auto px-4 py-6 pb-24">
        {messages.length === 0 ? (
          <div className="flex items-center justify-center h-full">
            <div className="text-center">
              <h2 className="text-2xl font-semibold mb-2 text-zinc-900 dark:text-zinc-200">
                How can I help you today?
              </h2>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                Start a conversation by typing a message below.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-6">
            {messages.map((message) => {
              return <ChatMessage key={message.id} message={message} />;
            })}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Input area - Fixed at bottom */}
      <div className="absolute bottom-0 left-0 right-0 border-t px-4 py-4 border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
        <div className="max-w-4xl mx-auto">
          <ChatInput onSend={handleSendMessage} disabled={chatProcessing} />
        </div>
      </div>
    </div>
  );
};
