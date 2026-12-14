import { Fragment, useEffect, useState, type ReactNode } from "react";
import { fetchAuthSession } from "aws-amplify/auth";
import { Hub } from "aws-amplify/utils";
import { SignInPage } from ".";
import { AuthUserContext, type AuthUser } from "@/contexts/AuthUserContext";

async function readUser(): Promise<AuthUser | null> {
  try {
    const { tokens } = await fetchAuthSession();
    const p = tokens?.idToken?.payload;
    if (!p?.sub) return null;
    const groups = Array.isArray(p["cognito:groups"]) ? (p["cognito:groups"] as string[]) : [];
    return {
      userId: p.sub,
      email: typeof p.email === "string" ? p.email : "",
      isAdmin: groups.includes("admins"),
    };
  } catch {
    return null;
  }
}

/**
 * Shows the sign-in page until someone is signed in, then the app.
 * Wrap <App /> with it in main.tsx (after Amplify.configure).
 * onSignedOut runs when the user signs out, so per-user state can be cleared.
 */
export const AuthGate = ({
  children,
  onSignedOut,
}: {
  children: ReactNode;
  onSignedOut?: () => void;
}) => {
  const [state, setState] = useState<"checking" | "signedOut" | "signedIn">("checking");
  const [user, setUser] = useState<AuthUser | null>(null);

  const refresh = async () => {
    const u = await readUser();
    setUser(u);
    setState(u ? "signedIn" : "signedOut");
  };

  useEffect(() => {
    refresh();
    // follow sign-in / sign-out from anywhere in the app
    return Hub.listen("auth", ({ payload }) => {
      if (payload.event === "signedIn") refresh();
      if (payload.event === "signedOut") {
        setUser(null);
        setState("signedOut");
        onSignedOut?.();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (state === "checking") return <div className="h-full w-full bg-white dark:bg-zinc-900" />;
  if (state === "signedOut" || !user) return <SignInPage onSignedIn={refresh} />;
  return (
    <AuthUserContext.Provider value={user}>
      {/* keyed by user: a different user gets a fresh app tree */}
      <Fragment key={user.userId}>{children}</Fragment>
    </AuthUserContext.Provider>
  );
};
