import { create } from "zustand";
import {
  listChatSessions,
  loadChatSession,
  deleteChatSession,
  savePlan,
  SessionMeta,
  ChatTurnRow,
} from "@/services/lambda-chat";
import { MOBILE_QUERY } from "@/hooks/useMediaQuery";
import { isCommunityPlan, type ChatMode, type CommunityPlan } from "@/types/plan";

export interface ThinkingStep {
  step: string;
  message: string;
  timestamp: Date;
  details?: any;
  status?: "running" | "complete" | "error" | "stopped";
}

export interface Message {
  id: string;
  content: string;
  role: "user" | "assistant";
  timestamp: Date;
  thinking?: string;
  thinkingSteps?: ThinkingStep[];
  /** Mode the turn was sent in (absent = ask). */
  mode?: ChatMode;
  /** The user pressed Stop on this turn (it was not stored). */
  stopped?: boolean;
  /** Assistant turn that produced a plan: shows a "View plan" link. */
  hasPlan?: boolean;
  /** Follow-up questions (or a clarifying question's options), one click to ask. */
  suggestions?: string[];
}

/** Where the plan panel stands for the current session. */
export type PlanStatus = "idle" | "drafting" | "error";
/** Saving a plan edited by hand. */
export type PlanSaveStatus = "idle" | "saving" | "saved" | "error";

// Width of the plan panel beside the chat, kept between visits.
const PLAN_WIDTH_KEY = "aethlo.planPanelWidth";
export const PLAN_WIDTH_DEFAULT = 440;
export const PLAN_WIDTH_MIN = 320;

/**
 * On a phone the plan is a sheet over the chat, so it never pops open by
 * itself (it would hide the answer being typed out); a "Plan" button above
 * the input opens it instead. Wider screens open it as before.
 */
function autoOpenPanel(): boolean {
  return !(typeof window !== "undefined" && window.matchMedia?.(MOBILE_QUERY).matches);
}

function loadPlanWidth(): number {
  try {
    const n = Number(localStorage.getItem(PLAN_WIDTH_KEY));
    return Number.isFinite(n) && n >= PLAN_WIDTH_MIN ? n : PLAN_WIDTH_DEFAULT;
  } catch {
    return PLAN_WIDTH_DEFAULT;
  }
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
      ...modeOf(turn),
    });
    messages.push({
      id: turn.chatTime,
      role: "assistant",
      content: turn.aiAnswer || "(no response)",
      timestamp: new Date(turn.chatTime),
      ...modeOf(turn),
      ...(isCommunityPlan(turn.plan) ? { hasPlan: true } : {}),
      ...(Array.isArray(turn.suggestions) && turn.suggestions.length ? { suggestions: turn.suggestions.map(String) } : {}),
    });
  });
  return messages;
}

function modeOf(turn: ChatTurnRow): { mode?: ChatMode } {
  return turn.mode === "plan" || turn.mode === "edit" ? { mode: turn.mode } : {};
}

/** The latest plan in a session's turns and the turn it is stored on. */
function latestPlan(turns: ChatTurnRow[]): { plan: CommunityPlan; chatTime: string } | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const p = turns[i].plan;
    if (isCommunityPlan(p)) return { plan: p, chatTime: turns[i].chatTime };
  }
  return null;
}

// Ask is the default for every new or reopened session: Plan costs more, so
// the user opts in again (with the confirmation) each time.
const freshPlanState = {
  chatMode: "ask" as ChatMode,
  plan: null as CommunityPlan | null,
  planChatTime: null as string | null,
  planStatus: "idle" as PlanStatus,
  planSaveStatus: "idle" as PlanSaveStatus,
  planOpen: false,
};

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

  // Ask / Plan mode and the plan panel on the right of the chat.
  chatMode: ChatMode;
  setChatMode: (mode: ChatMode) => void;
  /** Latest plan of the current session (each Plan turn revises it). */
  plan: CommunityPlan | null;
  /** chatTime of the turn the current plan is stored on. */
  planChatTime: string | null;
  planStatus: PlanStatus;
  planOpen: boolean;
  setPlan: (plan: CommunityPlan | null, chatTime?: string) => void;
  setPlanStatus: (status: PlanStatus) => void;
  setPlanOpen: (open: boolean) => void;
  /** Show a plan edited by hand and store it on its turn. */
  saveEditedPlan: (plan: CommunityPlan) => Promise<void>;
  planSaveStatus: PlanSaveStatus;

  /** Width of the plan panel beside the chat (px). */
  planWidth: number;
  setPlanWidth: (width: number) => void;

  /** Bumped to move the keyboard focus to the chat input. */
  chatFocusRequest: number;
  requestChatFocus: () => void;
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
    set({ currentSessionId: crypto.randomUUID(), messages: [buildGreeting()], ...freshPlanState }),

  selectSession: async (id) => {
    // No-op on reselecting the active session, and discard a stale load if the
    // user clicked away mid-fetch (also covers React StrictMode double-fire).
    if (get().currentSessionId === id) return;
    set({ currentSessionId: id, isLoadingSession: true, ...freshPlanState });
    try {
      const turns = await loadChatSession(id);
      if (get().currentSessionId !== id) return; // clicked away
      const latest = latestPlan(turns);
      set({
        messages: turnsToMessages(turns),
        isLoadingSession: false,
        plan: latest?.plan ?? null,
        planChatTime: latest?.chatTime ?? null,
        planOpen: !!latest && autoOpenPanel(),
      });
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
            ...freshPlanState,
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
      ...freshPlanState,
    }),

  evidenceMessageId: null,
  openEvidence: (messageId) => set({ evidenceMessageId: messageId }),
  closeEvidence: () => set({ evidenceMessageId: null }),

  ...freshPlanState,
  setChatMode: (mode) =>
    // Switching to Plan or Edit opens the panel so the user sees where the
    // plan will appear; switching back to Ask leaves the panel as it is.
    set(mode !== "ask" && autoOpenPanel() ? { chatMode: mode, planOpen: true } : { chatMode: mode }),
  setPlan: (plan, chatTime) =>
    set({
      plan,
      planStatus: "idle",
      planSaveStatus: "idle",
      ...(chatTime ? { planChatTime: chatTime } : {}),
      ...(plan && autoOpenPanel() ? { planOpen: true } : {}),
    }),
  setPlanStatus: (planStatus) =>
    set(planStatus === "drafting" && autoOpenPanel() ? { planStatus, planOpen: true } : { planStatus }),
  setPlanOpen: (planOpen) => set({ planOpen }),

  saveEditedPlan: async (plan) => {
    const { currentSessionId: sid, planChatTime } = get();
    set({ plan, planSaveStatus: "saving" });
    if (!planChatTime) {
      set({ planSaveStatus: "error" });
      return;
    }
    try {
      const saved = await savePlan(sid, planChatTime, plan);
      if (get().currentSessionId !== sid || get().plan !== plan) return; // moved on
      set({ planSaveStatus: "saved", ...(isCommunityPlan(saved) ? { plan: saved } : {}) });
    } catch (e) {
      console.error("[ChatStore] Failed to save the edited plan:", e);
      if (get().currentSessionId === sid) set({ planSaveStatus: "error" });
    }
  },

  planWidth: loadPlanWidth(),
  setPlanWidth: (width) => {
    const w = Math.round(Math.max(PLAN_WIDTH_MIN, width));
    set({ planWidth: w });
    try {
      localStorage.setItem(PLAN_WIDTH_KEY, String(w));
    } catch {
      /* private mode: width just isn't remembered */
    }
  },

  chatFocusRequest: 0,
  requestChatFocus: () => set((s) => ({ chatFocusRequest: s.chatFocusRequest + 1 })),
}));
