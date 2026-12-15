import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { signOut } from "aws-amplify/auth";
import { LogOut, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuthUser } from "@/contexts/AuthUserContext";

/**
 * Account menu at the far right of the top bar: shows who is signed in and
 * a Log out action. Same look and behaviour as AdminSettings and the
 * LanguageSwitcher dropdown. Signing out fires Amplify's "signedOut" event,
 * which AuthGate turns into the sign-in page (and clears this user's chats).
 */
export const UserMenu = () => {
  const { t } = useTranslation();
  const user = useAuthUser();
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  // Close the dropdown when clicking outside it or pressing Escape
  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  if (!user) return null;

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut();
    } catch (e) {
      // Tokens are cleared locally even if revoking them on the server failed.
      console.warn("[Auth] Sign-out error:", e);
      setSigningOut(false);
    }
  };

  return (
    <div className="relative" ref={wrapperRef}>
      <Button
        onClick={() => setOpen((v) => !v)}
        size="icon"
        variant="ghost"
        aria-label={t("account.account")}
        aria-expanded={open}
        title={`${t("account.account")}: ${user.email}`}
        className="h-9 w-9 hover:bg-zinc-100 text-zinc-600 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
      >
        <UserRound className="h-4 w-4" />
      </Button>

      {open && (
        <div className="absolute right-0 mt-2 w-72 rounded-lg border border-zinc-200 bg-white shadow-lg z-50 dark:bg-zinc-900 dark:border-zinc-700 overflow-hidden">
          <div className="px-3 py-2.5 border-b border-zinc-200 dark:border-zinc-700">
            <div className="text-xs text-zinc-500 dark:text-zinc-400">{t("account.signedInAs")}</div>
            <div className="flex items-start gap-2 mt-0.5">
              <span className="flex-1 break-all text-sm font-medium text-zinc-900 dark:text-zinc-100" title={user.email}>
                {user.email}
              </span>
              {user.isAdmin && (
                <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                  {t("account.admin")}
                </span>
              )}
            </div>
          </div>
          <button
            onClick={handleSignOut}
            disabled={signingOut}
            className="flex items-center gap-2 w-full px-3 py-2 text-sm text-left transition-colors text-zinc-700 hover:bg-zinc-100 disabled:opacity-60 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <LogOut className="h-4 w-4" />
            <span className="flex-1">{signingOut ? t("account.signingOut") : t("account.signOut")}</span>
          </button>
        </div>
      )}
    </div>
  );
};
