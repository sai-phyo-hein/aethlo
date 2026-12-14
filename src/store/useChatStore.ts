import { create } from "zustand";
import {
  listChatSessions,
  loadChatSession,
  deleteChatSession,
  SessionMeta,
  ChatTurnRow,
} from "@/services/lambda-chat";

export interface ThinkingStep {
  step: string;
  message: string;
  timestamp: Date;
  details?: any;
  status?: "running" | "complete" | "error";
}

export interface Message {
  id: string;
  content: string;
  role: "user" | "assistant";
  timestamp: Date;
  thinking?: string;
  thinkingSteps?: ThinkingStep[];
}

// Greeting has a fixed id ("1") so the language-sync effect in chat-section can
// find and re-translate it. Content is filled there — the store has no i18n.
function buildGreeting(): Message {
  return { id: "1", content: "", role: "assistant", timestamp: new Date() };
}

/**
 * Convert persisted turns into user/assistant message pairs. Loaded history
 * intentionally omits thinking/thinkingSteps so chat-message renders no thinking
 * block for it (chat-message.tsx gates the block on those fields being set).
 */
function turnsToMessages(turns: ChatTurnRow[]): Message[] {
  const messages: Message[] = [];
  turns.forEach((turn) => {
    messages.push({
      // chatTime is unique per turn within a session (it's the DynamoDB range
      // key), so it's a stable id. The assistant message uses chatTime directly
      // — matching the LIVE path, where chat-section's response handler sets
      // id = chatTime — so the evidence badge (which fetches
      // {chatSessionId}/{chatTime}.md) can target a reloaded turn exactly like
      // a fresh one. The user message is disambiguated with a -u suffix.
      id: `${turn.chatTime}-u`,
      role: "user",
      content: turn.userInput || "",
      timestamp: new Date(turn.chatTime),
    });
    messages.push({
      id: turn.chatTime,
      role: "assistant",
      content: turn.aiAnswer || "(no response)",
      timestamp: new Date(turn.chatTime),
    });
  });
  return messages;
}

interface ChatState {
  chatProcessing: boolean;
  setChatProcessing: (processing: boolean) => void;

  messages: Message[];
  setMessages: (
    updater: Message[] | ((prev: Message[]) => Message[])
  ) => void;

  sessions: SessionMeta[];
  currentSessionId: string;
  isLoadingSession: boolean;

  startNewSession: () => void;
  selectSession: (id: string) => Promise<void>;
  refreshSessions: () => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  /** Drop everything of the signed-in user (call on sign-out / user switch). */
  resetForSignOut: () => void;

  // Evidence dialog: the chatTime (= assistant message id) of the turn whose
  // aggregated S3 file to show. null = dialog closed.
  evidenceMessageId: string | null;
  openEvidence: (messageId: string) => void;
  closeEvidence: () => void;
}

export const useChatStore = create<ChatState>((set, get) => ({
  chatProcessing: false,
  setChatProcessing: (processing) => set({ chatProcessing: processing }),

  messages: [buildGreeting()],
  setMessages: (updater) =>
    set((state) => ({
      messages:
        typeof updater === "function" ? updater(state.messages) : updater,
    })),

  sessions: [],
  // A fresh id per app load: the user can start typing immediately or pick a
  // past session from the sidebar. crypto.randomUUID() is available in secure
  // contexts (localhost dev + https prod).
  currentSessionId: crypto.randomUUID(),
  isLoadingSession: false,

  startNewSession: () =>
    set({ currentSessionId: crypto.randomUUID(), messages: [buildGreeting()] }),

  selectSession: async (id) => {
    // No-op on reselecting the active session, and discard a stale load if the
    // user clicked away mid-fetch (also covers React StrictMode double-fire).
    if (get().currentSessionId === id) return;
    set({ currentSessionId: id, isLoadingSession: true });
    try {
      const turns = await loadChatSession(id);
      if (get().currentSessionId !== id) return; // clicked away
      set({ messages: turnsToMessages(turns), isLoadingSession: false });
    } catch (e) {
      console.error("[ChatStore] Failed to load session:", e);
      if (get().currentSessionId === id) set({ isLoadingSession: false });
    }
  },

  refreshSessions: async () => {
    try {
      const sessions = await listChatSessions();
      set({ sessions });
    } catch (e) {
      console.error("[ChatStore] Failed to refresh sessions:", e);
    }
  },

  deleteSession: async (id) => {
    try {
      await deleteChatSession(id);
      set((state) => {
        const sessions = state.sessions.filter((s) => s.id !== id);
        // If we deleted the active session, start fresh so the chat pane
        // never shows messages for a session that no longer exists.
        if (state.currentSessionId === id) {
          return {
            sessions,
            currentSessionId: crypto.randomUUID(),
            messages: [buildGreeting()],
          };
        }
        return { sessions };
      });
    } catch (e) {
      console.error("[ChatStore] Failed to delete session:", e);
    }
  },

  resetForSignOut: () =>
    set({
      sessions: [],
      currentSessionId: crypto.randomUUID(),
      messages: [buildGreeting()],
      isLoadingSession: false,
      chatProcessing: false,
      evidenceMessageId: null,
    }),

  evidenceMessageId: null,
  openEvidence: (messageId) => set({ evidenceMessageId: messageId }),
  closeEvidence: () => set({ evidenceMessageId: null }),
}));
