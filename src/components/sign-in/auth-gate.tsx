import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { fetchAuthSession, signOut } from "aws-amplify/auth";
import { Hub } from "aws-amplify/utils";
import { SignInPage } from ".";
import { AuthUserContext, type AuthUser } from "@/contexts/AuthUserContext";
import { SessionTimeout } from "./session-timeout";
import {
  IDLE_TIMEOUT_MS,
  MAX_SESSION_MS,
  SIGNED_OUT_KEY,
  broadcastSignedOut,
  parseSignedOut,
  readLastActive,
  sessionState,
  type ExpiryReason,
} from "./session-policy";

interface Session {
  user: AuthUser;
  /** When the email code was entered (ID token auth_time), in ms. */
  authTimeMs: number;
}

async function readSession(): Promise<Session | null> {
  try {
    const { tokens } = await fetchAuthSession();
    const p = tokens?.idToken?.payload;
    if (!p?.sub) return null;
    const groups = Array.isArray(p["cognito:groups"]) ? (p["cognito:groups"] as string[]) : [];
    const authTime = typeof p.auth_time === "number" ? p.auth_time : typeof p.iat === "number" ? p.iat : 0;
    return {
      user: {
        userId: p.sub,
        email: typeof p.email === "string" ? p.email : "",
        isAdmin: groups.includes("admins"),
      },
      authTimeMs: authTime * 1000,
    };
  } catch {
    return null;
  }
}

/**
 * Shows the sign-in page until someone is signed in, then the app.
 * Wrap <App /> with it in main.tsx (after Amplify.configure).
 * onSignedOut runs when the user signs out, so per-user state can be cleared.
 *
 * While signed in it also ends the session after inactivity and at the
 * absolute limit (session-policy.ts), and follows sign-outs in other tabs.
 */
export const AuthGate = ({
  children,
  onSignedOut,
}: {
  children: ReactNode;
  onSignedOut?: () => void;
}) => {
  const { t } = useTranslation();
  const [state, setState] = useState<"checking" | "signedOut" | "signedIn">("checking");
  const [session, setSession] = useState<Session | null>(null);
  // Why the last session ended, shown on the sign-in page.
  const [notice, setNotice] = useState<ExpiryReason | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const pendingReason = useRef<ExpiryReason | null>(null);

  /** Show the sign-in page and clear per-user state, once per sign-out. */
  const goSignedOut = (broadcast: boolean) => {
    if (stateRef.current === "signedOut") return;
    stateRef.current = "signedOut";
    if (broadcast) broadcastSignedOut(pendingReason.current ?? "manual");
    pendingReason.current = null;
    setSession(null);
    setState("signedOut");
    onSignedOut?.();
  };

  /** Sign out: revokes the refresh token and drops the tokens in this browser. */
  const endSession = async (reason: ExpiryReason | null) => {
    pendingReason.current = reason;
    setNotice(reason);
    try {
      await signOut();
    } catch (e) {
      // The tokens are cleared locally even if revoking them on the server failed.
      console.warn("[Auth] Sign-out failed:", e);
    }
    goSignedOut(true); // in case the signedOut event didn't fire
  };

  const refresh = async () => {
    const s = await readSession();
    if (!s) {
      stateRef.current = "signedOut";
      setSession(null);
      setState("signedOut");
      return;
    }
    // A page reopened after the limits ran out: sign out before showing anything.
    const now = sessionState(s.authTimeMs, readLastActive(), Date.now());
    if (now.kind === "ended") {
      stateRef.current = "checking";
      await endSession(now.reason);
      return;
    }
    setNotice(null);
    setSession(s);
    stateRef.current = "signedIn";
    setState("signedIn");
  };

  useEffect(() => {
    refresh();
    // follow sign-in / sign-out from anywhere in the app
    const stopHub = Hub.listen("auth", ({ payload }) => {
      if (payload.event === "signedIn") refresh();
      if (payload.event === "signedOut") goSignedOut(true);
    });
    // another tab signed out (the tokens are shared, so this one is out too)
    const onStorage = (e: StorageEvent) => {
      if (e.key !== SIGNED_OUT_KEY || !e.newValue) return;
      const reason = parseSignedOut(e.newValue);
      if (!reason || stateRef.current !== "signedIn") return;
      if (reason !== "manual") setNotice(reason);
      goSignedOut(false);
      signOut().catch(() => {}); // clear anything this tab still holds
    };
    window.addEventListener("storage", onStorage);
    return () => {
      stopHub();
      window.removeEventListener("storage", onStorage);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (state === "checking") return <div className="h-full w-full bg-white dark:bg-zinc-900" />;
  if (state === "signedOut" || !session)
    return (
      <SignInPage
        onSignedIn={refresh}
        notice={
          notice === "idle"
            ? t("session.signedOutIdle", { minutes: IDLE_TIMEOUT_MS / 60_000 })
            : notice === "expired"
              ? t("session.signedOutExpired", { hours: MAX_SESSION_MS / 3_600_000 })
              : undefined
        }
      />
    );
  return (
    <AuthUserContext.Provider value={session.user}>
      <SessionTimeout authTimeMs={session.authTimeMs} onExpire={endSession} onSignOut={() => endSession(null)} />
      {/* keyed by user: a different user gets a fresh app tree */}
      <Fragment key={session.user.userId}>{children}</Fragment>
    </AuthUserContext.Provider>
  );
};
