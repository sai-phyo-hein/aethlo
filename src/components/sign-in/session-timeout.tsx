import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  MAX_SESSION_MS,
  sessionState,
  readLastActive,
  writeLastActive,
  type ExpiryReason,
  type SessionState,
} from "./session-policy";

// Activity that keeps a session alive. mousemove only counts while no warning
// shows, so the warning needs a real click or key press to go away.
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart", "scroll"] as const;
const WRITE_EVERY_MS = 15 * 1000; // localStorage write throttle
const TICK_MS = 15 * 1000; // how often to check while active (1 s while warning)

/**
 * Signs the person out after inactivity or at the absolute session limit (see
 * session-policy.ts), with a one-minute warning first. Mounted by AuthGate
 * while someone is signed in. Activity in any tab of this browser counts.
 */
export const SessionTimeout = ({
  authTimeMs,
  onExpire,
  onSignOut,
}: {
  /** When the person signed in: the ID token's auth_time, in ms. */
  authTimeMs: number;
  /** Called once when the session runs out. */
  onExpire: (reason: ExpiryReason) => void;
  /** "Log out" on the warning. */
  onSignOut: () => void;
}) => {
  const { t } = useTranslation();
  const [state, setState] = useState<SessionState>({ kind: "active" });
  const lastWrite = useRef(0);
  const memLastActive = useRef(0); // for browsers without localStorage
  const expired = useRef(false);
  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;
  const stateRef = useRef(state);
  stateRef.current = state;

  const check = () => {
    if (expired.current) return;
    const last = Math.max(readLastActive() ?? 0, memLastActive.current) || null;
    const s = sessionState(authTimeMs, last, Date.now());
    if (s.kind === "ended") {
      expired.current = true;
      onExpireRef.current(s.reason);
    }
    setState(s);
  };

  const markActive = (force = false) => {
    if (expired.current) return;
    const now = Date.now();
    memLastActive.current = now;
    if (force || now - lastWrite.current > WRITE_EVERY_MS) {
      lastWrite.current = now;
      writeLastActive(now);
    }
    if (stateRef.current.kind === "warning") check();
  };

  // Check at once (the page may have been reopened hours later), then on a timer.
  useEffect(() => {
    check();
    const delay = state.kind === "warning" ? 1000 : TICK_MS;
    const id = window.setInterval(check, delay);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authTimeMs, state.kind]);

  useEffect(() => {
    const onActivity = () => markActive();
    const onMouseMove = () => {
      if (stateRef.current.kind !== "warning") markActive();
    };
    // Timers stall in background tabs and while a laptop sleeps: check on return.
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    ACTIVITY_EVENTS.forEach((e) => window.addEventListener(e, onActivity, { passive: true, capture: true }));
    window.addEventListener("mousemove", onMouseMove, { passive: true });
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      ACTIVITY_EVENTS.forEach((e) => window.removeEventListener(e, onActivity, { capture: true }));
      window.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authTimeMs]);

  if (state.kind !== "warning") return null;
  const seconds = Math.max(1, Math.ceil(state.msLeft / 1000));
  const idle = state.reason === "idle";

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="session-timeout-title"
        aria-describedby="session-timeout-body"
        className="w-full max-w-sm rounded-2xl border border-zinc-200 bg-white p-6 shadow-lg dark:border-zinc-700 dark:bg-zinc-800"
      >
        <div className="flex items-center gap-2">
          <Clock className="h-5 w-5 text-[#4bb09a]" />
          <h2 id="session-timeout-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
            {idle ? t("session.idleTitle") : t("session.expiringTitle")}
          </h2>
        </div>
        <p id="session-timeout-body" className="mt-2 text-sm text-zinc-600 dark:text-zinc-300" aria-live="polite">
          {idle ? t("session.idleBody", { count: seconds }) : t("session.expiringBody", { count: seconds, hours: MAX_SESSION_MS / 3_600_000 })}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={onSignOut} className="text-zinc-600 dark:text-zinc-300">
            {t("account.signOut")}
          </Button>
          {idle && (
            <Button
              autoFocus
              onClick={() => markActive(true)}
              className="bg-[#4bb09a] hover:bg-[#3d9684] text-white"
            >
              {t("session.stay")}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};
