/**
 * How long a sign-in lasts. Two limits, whichever comes first:
 *
 *   - Idle: signed out after IDLE_TIMEOUT_MS with no clicks, keys, touches or
 *     scrolling in any Aethlo tab. A warning shows WARNING_MS before.
 *   - Absolute: signed out MAX_SESSION_MS after the email code was entered,
 *     however active the person is. Measured from the ID token's `auth_time`,
 *     which Cognito keeps the same across token refreshes.
 *
 * The Cognito app client's refresh token lasts MAX_SESSION_MS too (see
 * docs/quickstart.sh), so the user pool enforces the absolute limit even if
 * this code never runs, and the Lambdas refuse tokens older than it
 * (packages/kg-reasoning/auth.ts). Keep the three in step.
 */
export const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const WARNING_MS = 60 * 1000; // 1 minute
export const MAX_SESSION_MS = 8 * 60 * 60 * 1000; // 8 hours

/** Last activity in any tab (ms since epoch), shared through localStorage. */
export const LAST_ACTIVE_KEY = "aethlo.lastActive";
/** Written on every sign-out, so the other open tabs sign out too. */
export const SIGNED_OUT_KEY = "aethlo.signedOut";

export type ExpiryReason = "idle" | "expired";

export type SessionState =
  | { kind: "active" }
  | { kind: "warning"; reason: ExpiryReason; msLeft: number }
  | { kind: "ended"; reason: ExpiryReason };

/**
 * Where a session stands now.
 * authTimeMs: when the person signed in (`auth_time` × 1000).
 * lastActiveMs: last activity seen, or null if none recorded. Activity from
 * before this sign-in is ignored, so an old value never ends a new session.
 */
export function sessionState(authTimeMs: number, lastActiveMs: number | null, nowMs: number): SessionState {
  const active = Math.max(authTimeMs, lastActiveMs ?? 0);
  const idleLeft = active + IDLE_TIMEOUT_MS - nowMs;
  const capLeft = authTimeMs + MAX_SESSION_MS - nowMs;
  const reason: ExpiryReason = capLeft <= idleLeft ? "expired" : "idle";
  const msLeft = Math.min(idleLeft, capLeft);
  if (msLeft <= 0) return { kind: "ended", reason };
  if (msLeft <= WARNING_MS) return { kind: "warning", reason, msLeft };
  return { kind: "active" };
}

export function readLastActive(): number | null {
  try {
    const v = Number(localStorage.getItem(LAST_ACTIVE_KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

export function writeLastActive(nowMs: number) {
  try {
    localStorage.setItem(LAST_ACTIVE_KEY, String(nowMs));
  } catch {
    /* private mode without storage: this tab still tracks activity in memory */
  }
}

/** Tell the other tabs this browser signed out. */
export function broadcastSignedOut(reason: ExpiryReason | "manual") {
  try {
    localStorage.setItem(SIGNED_OUT_KEY, JSON.stringify({ reason, at: Date.now() }));
    localStorage.removeItem(LAST_ACTIVE_KEY);
  } catch {
    /* ignore */
  }
}

/** The reason in a SIGNED_OUT_KEY value written by another tab. */
export function parseSignedOut(value: string | null): ExpiryReason | "manual" | null {
  if (!value) return null;
  try {
    const r = JSON.parse(value)?.reason;
    return r === "idle" || r === "expired" || r === "manual" ? r : null;
  } catch {
    return null;
  }
}
