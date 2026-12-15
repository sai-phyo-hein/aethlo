import { fetchAuthSession } from "aws-amplify/auth";
import { LAMBDA_URLS } from "../lambdaBackendUrls";

/**
 * Headers for every backend call: the signed-in user's Cognito ID token. The
 * Lambdas verify it and take the userId from it, so each user only ever sees
 * and writes their own chat sessions. fetchAuthSession refreshes an expired
 * token on its own.
 */
export const authHeaders = async (): Promise<Record<string, string>> => {
  const { tokens } = await fetchAuthSession();
  const idToken = tokens?.idToken?.toString();
  if (!idToken) throw new Error("Not signed in");
  return { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` };
};

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  message: string;
  requestId: string;
  /**
   * The active chat session id, owned by the useChatStore (set by NewChat /
   * selecting a session in the sidebar). Groups a conversation's turns under
   * one id in the backend's ChatMessages DynamoDB table.
   */
  chatSessionId: string;
  /**
   * Compact prior conversation (windowed + truncated), so the backend can
   * resolve references like "it", "that", "the above" across turns.
   * Built by buildCompactHistory in chat-section.
   */
  history?: ChatTurn[];
  /**
   * "ask" (default): step-by-step answers. "plan": the full pipeline plus a
   * planner step that streams back a CommunityPlan (plan_start, then plan or
   * plan_error chunks after the response chunk).
   */
  mode?: "ask" | "plan" | "edit";
  /**
   * Plan and Edit modes: the plan on screen (maybe edited by hand), which the
   * backend revises. Without it the backend uses the latest stored plan.
   */
  plan?: unknown;
}

export interface ChatResponse {
  [key: string]: any;
}

/** Sidebar entry — a session summary (Scan + group on the backend). */
export interface SessionMeta {
  id: string;
  title: string;
  timestamp: string;
  turnCount: number;
}

/** One persisted turn (Query result row on the backend). */
export interface ChatTurnRow {
  chatSessionId: string;
  chatTime: string;
  userInput: string;
  aiAnswer: string;
  /** "ask" | "plan" | "edit"; absent on turns from before chat modes existed. */
  mode?: string;
  /** The plan built on a Plan-mode turn (a CommunityPlan). */
  plan?: unknown;
  /** Clickable follow-up questions shown under the answer. */
  suggestions?: string[];
}

/**
 * Fetch the list of past sessions (newest first) from the ChatHistory
 * Function URL. Non-streaming: returns parsed JSON. Empty until that URL is
 * filled in lambdaBackendUrls after `npx sst deploy`.
 */
export const listChatSessions = async (): Promise<SessionMeta[]> => {
  const res = await fetch(LAMBDA_URLS.chatHistory, {
    method: "POST",
    headers: await authHeaders(),
    body: JSON.stringify({ action: "list" }),
  });
  if (!res.ok) throw new Error(`listChatSessions failed: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.sessions) ? data.sessions : [];
};

/**
 * Load one session's turns (oldest first) from the ChatHistory Function URL.
 * Non-streaming: returns parsed JSON.
 */
export const loadChatSession = async (
  chatSessionId: string
): Promise<ChatTurnRow[]> => {
  const res = await fetch(LAMBDA_URLS.chatHistory, {
    method: "POST",
    headers: await authHeaders(),
    body: JSON.stringify({ action: "load", chatSessionId }),
  });
  if (!res.ok) throw new Error(`loadChatSession failed: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.turns) ? data.turns : [];
};

/**
 * Delete one session and all its turns from the ChatHistory Function URL.
 * Non-streaming: returns parsed JSON. No-op (deleted: 0) if the id is unknown.
 */
export const deleteChatSession = async (
  chatSessionId: string
): Promise<void> => {
  const res = await fetch(LAMBDA_URLS.chatHistory, {
    method: "POST",
    headers: await authHeaders(),
    body: JSON.stringify({ action: "delete", chatSessionId }),
  });
  if (!res.ok) throw new Error(`deleteChatSession failed: ${res.status}`);
};

/**
 * Store a plan the user edited by hand on the turn that holds the session's
 * current plan (chatTime), so it comes back when the session is reopened.
 * Returns the plan as the backend normalized it.
 */
export const savePlan = async (
  chatSessionId: string,
  chatTime: string,
  plan: unknown
): Promise<unknown> => {
  const res = await fetch(LAMBDA_URLS.chatHistory, {
    method: "POST",
    headers: await authHeaders(),
    body: JSON.stringify({ action: "savePlan", chatSessionId, chatTime, plan }),
  });
  if (!res.ok) throw new Error(`savePlan failed: ${res.status}`);
  const data = await res.json();
  return data?.plan;
};

/**
 * Fetch one turn's aggregated-retrieval markdown from S3 via the ChatHistory
 * `evidence` action. chatTime is the assistant message's id (see
 * chat-section's response handler + turnsToMessages). Returns the raw
 * markdown string; throws with `.status` on the Error on failure — a 404
 * means this turn has no aggregated file (skipped retrieval / predates the
 * feature).
 */
export const fetchEvidence = async (
  chatSessionId: string,
  chatTime: string
): Promise<string> => {
  const res = await fetch(LAMBDA_URLS.chatHistory, {
    method: "POST",
    headers: await authHeaders(),
    body: JSON.stringify({ action: "evidence", chatSessionId, chatTime }),
  });
  if (!res.ok) {
    const err = new Error(`fetchEvidence failed: ${res.status}`);
    (err as Error & { status: number }).status = res.status;
    throw err;
  }
  const data = await res.json();
  return typeof data?.content === "string" ? data.content : "";
};

/**
 * Stop a running turn: the ChatHistory Lambda leaves a marker that the
 * ChatHandler checks between steps, so the backend halts after the step in
 * progress and does not store the turn. Best effort: never throws.
 */
export const stopChat = async (chatSessionId: string, requestId: string): Promise<void> => {
  try {
    await fetch(LAMBDA_URLS.chatHistory, {
      method: "POST",
      headers: await authHeaders(),
      body: JSON.stringify({ action: "stop", chatSessionId, requestId }),
    });
  } catch (e) {
    console.warn("stopChat failed:", e);
  }
};

/**
 * Stream one turn. Aborting `signal` (the Stop button) drops the stream at
 * once and resolves; call stopChat as well to halt the backend.
 */
export const callLambdaChatHandler = async (
  request: ChatRequest,
  onChunk?: (data: any) => void,
  signal?: AbortSignal
): Promise<void> => {
  const functionUrl = LAMBDA_URLS.kgReasoningHandler;

  let response: Response;
  try {
    response = await fetch(functionUrl, {
      method: "POST",
      headers: await authHeaders(),
      body: JSON.stringify(request),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) return;
    console.error("FETCH FAILED (network/CORS):", err);
    throw err;
  }

  if (!response.ok || !response.body) {
    const text = await response.text();
    console.error("4. Bad response body:", text);
    throw new Error(`Lambda error: ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    let done: boolean, value: Uint8Array | undefined;
    try {
      ({ done, value } = await reader.read());
    } catch (err) {
      if (!signal?.aborted) console.error("6. reader.read() threw:", err);
      break;
    }

    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const json = JSON.parse(line.trim());
        if (onChunk) onChunk(json);
      } catch (e) {
        console.error("10. JSON parse error on line:", line, e);
      }
    }
  }

};
