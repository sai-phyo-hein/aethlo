import { useState, useRef } from "react";
import { ChatMessage } from "./chat-message";
import { ChatInput } from "./chat-input";
import { LAMBDA_URLS } from "../../lambdaBackendUrls";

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
  const [isLoading, setIsLoading] = useState(false);
  const currentAssistantMessageId = useRef<string | null>(null);

  const addThinkingStep = (step: string, message: string, details?: any, status: ThinkingStep['status'] = 'running') => {
    if (!currentAssistantMessageId.current) return;

    setMessages((prev) =>
      prev.map((msg) =>
        msg.id === currentAssistantMessageId.current
          ? {
              ...msg,
              thinkingSteps: [
                ...(msg.thinkingSteps || []),
                {
                  step,
                  message,
                  timestamp: new Date(),
                  details,
                  status,
                },
              ],
            }
          : msg
      )
    );
  };

  const updateLastThinkingStep = (updates: Partial<ThinkingStep>) => {
    if (!currentAssistantMessageId.current) return;

    setMessages((prev) =>
      prev.map((msg) => {
        if (msg.id !== currentAssistantMessageId.current) return msg;
        
        const steps = msg.thinkingSteps || [];
        if (steps.length === 0) return msg;
        
        const updatedSteps = [...steps];
        updatedSteps[updatedSteps.length - 1] = {
          ...updatedSteps[updatedSteps.length - 1],
          ...updates,
        };
        
        return {
          ...msg,
          thinkingSteps: updatedSteps,
        };
      })
    );
  };

  const updateAssistantMessage = (content: string) => {
    console.log('[updateAssistantMessage] Called with content length:', content?.length);
    console.log('[updateAssistantMessage] currentAssistantMessageId:', currentAssistantMessageId.current);
    console.log('[updateAssistantMessage] currentAssistantMessageId type:', typeof currentAssistantMessageId.current);
    
    if (!currentAssistantMessageId.current) {
      console.warn('[updateAssistantMessage] No current assistant message ID, returning early');
      return;
    }

    setMessages((prev) => {
      console.log('[updateAssistantMessage] Updating messages, prev count:', prev.length);
      console.log('[updateAssistantMessage] Looking for ID:', currentAssistantMessageId.current);
      
      const updated = prev.map((msg) => {
        const matches = msg.id === currentAssistantMessageId.current;
        console.log(`[updateAssistantMessage] Checking msg.id=${msg.id} (${typeof msg.id}) === ${currentAssistantMessageId.current} (${typeof currentAssistantMessageId.current}): ${matches}`);
        
        return matches ? { ...msg, content } : msg;
      });
      
      console.log('[updateAssistantMessage] Updated messages, new count:', updated.length);
      return updated;
    });
  };

  const handleSendMessage = async (content: string) => {
    // Add user message
    const newMessage: Message = {
      id: Date.now().toString(),
      content,
      role: "user",
      timestamp: new Date(),
    };
    setMessages((prev) => [...prev, newMessage]);
    setIsLoading(true);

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
      // Get the Lambda function URL (use streaming endpoint)
      const functionUrl = LAMBDA_URLS.kgReasoningHandlerStreaming || LAMBDA_URLS.kgReasoningHandler;
      
      if (!functionUrl) {
        throw new Error('Lambda function URL not configured. Please add it to src/lambdaBackendUrls.ts');
      }

      console.log('[handleSendMessage] Calling Lambda at URL:', functionUrl);
    } catch (error) {
      console.error("Error calling Lambda:", error);
      updateAssistantMessage("I apologize, but I encountered an error while processing your request. Please try again.");
      setIsLoading(false);
      currentAssistantMessageId.current = null;
    }
  };

  return (
    <div className="flex flex-col h-full max-w-4xl mx-auto w-full">
      {/* Messages area */}
      <div className="flex-1 overflow-y-auto px-4 py-6">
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
              console.log('[Render] Rendering message:', message.id, 'content length:', message.content?.length, 'first 50 chars:', message.content?.substring(0, 50));
              return <ChatMessage key={message.id} message={message} />;
            })}
          </div>
        )}
      </div>

      {/* Input area */}
      <div className="border-t px-4 py-4 border-zinc-200 dark:border-zinc-800">
        <ChatInput onSend={handleSendMessage} disabled={isLoading} />
      </div>
    </div>
  );
};
