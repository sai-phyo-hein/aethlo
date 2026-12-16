import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { IntroVideoButton } from "./intro-video";
import { ArrowLeft, Loader2, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/contexts/ThemeContext";
import { LanguageSwitcher } from "@/components/nav-top-bar/language-switcher";
import AethloCutoutLogo from "./aethlo-cutout-logo";
import { amplifyEmailCodeAuth, errorDetail, errorKey, type EmailCodeAuth } from "./email-code-auth";

/**
 * Sign-in page: passwordless, email one-time code (Amplify / Cognito).
 *   1. email → signIn(USER_AUTH, EMAIL_OTP) emails a code
 *   2. code  → confirmSignIn → onSignedIn()
 * Only predefined users can sign in (self sign-up is off in the user pool).
 * Uses the app's ThemeContext, i18next strings under "auth.*", and Button.
 */

interface SignInPageProps {
  /** Called once signed in: show the app. */
  onSignedIn: () => void;
  /** Auth backend. Default: Amplify email one-time code. */
  auth?: EmailCodeAuth;
  /** Exact code length if known (form then submits by itself). Left out: 6–8 digits accepted. */
  codeLength?: number;
  /** Seconds before "Send a new code" unlocks. Default 30. */
  resendAfter?: number;
  /** Optional small line under the email form (already translated). */
  footnote?: string;
  /** Optional note above the email form, e.g. why the last session ended (already translated). */
  notice?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// same look as the nav bar's ghost icon buttons
const toolButton =
  "h-9 w-9 hover:bg-zinc-100 text-zinc-600 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200";
const inputClass =
  "h-11 w-full rounded-xl border-2 border-zinc-300 bg-white px-4 text-sm text-zinc-900 placeholder-zinc-400 transition-colors " +
  "focus:outline-none focus:border-[#4bb09a] disabled:opacity-50 aria-[invalid=true]:border-red-500 " +
  "dark:border-zinc-700 dark:bg-zinc-900 dark:text-white dark:placeholder-zinc-500";
const primaryButton = "h-11 w-full rounded-xl bg-[#4bb09a] hover:bg-[#3d9684] text-white disabled:bg-zinc-400 dark:disabled:bg-zinc-600";

export const SignInPage = ({ onSignedIn, auth = amplifyEmailCodeAuth, codeLength, resendAfter = 30, footnote, notice }: SignInPageProps) => {
  const { t } = useTranslation();
  const { theme, toggleTheme } = useTheme();

  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(""); // an error key, translated at render so it follows the language
  const [detail, setDetail] = useState(""); // the raw error, shown when it has no message of its own
  const [wait, setWait] = useState(0);
  const emailRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const firstRender = useRef(true);

  const maxLen = codeLength ?? 8;
  const okLen = (v: string) => (codeLength ? v.length === codeLength : v.length >= 6 && v.length <= 8);

  useEffect(() => {
    if (wait <= 0) return;
    const id = window.setTimeout(() => setWait((w) => w - 1), 1000);
    return () => window.clearTimeout(id);
  }, [wait]);

  // move focus when the step changes (not on first load)
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    (step === "code" ? codeRef : emailRef).current?.focus();
  }, [step]);

  /** Show an error: the translated message, plus the raw one if it has no text of its own. */
  const fail = (step: string, err: unknown) => {
    console.error(`[Auth] ${step} failed:`, err);
    const key = errorKey(err);
    setError(key);
    setDetail(key === "Unknown" || key === "AuthUserPoolException" ? errorDetail(err) : "");
  };

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (!EMAIL_RE.test(email.trim())) return setError("InvalidEmail");
    setBusy(true);
    setError("");
    setDetail("");
    try {
      if ((await auth.sendCode(email)) === "done") return onSignedIn();
      setCode("");
      setStep("code");
      setWait(resendAfter);
    } catch (err) {
      fail("Sending the code", err);
    } finally {
      setBusy(false);
    }
  };

  const verify = async (value = code, e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !okLen(value)) return;
    setBusy(true);
    setError("");
    setDetail("");
    try {
      if (await auth.verifyCode(value)) return onSignedIn();
      setError("CodeMismatchException");
      setCode("");
    } catch (err) {
      fail("Checking the code", err);
      setCode("");
      const name = (err as Error)?.name;
      if (name === "NotAuthorizedException" || name === "TooManyFailedAttemptsException") setWait(0);
    } finally {
      setBusy(false);
      setTimeout(() => codeRef.current?.focus(), 0);
    }
  };

  const errorLine = error && (
    <p id="signin-error" role="alert" className="text-sm text-red-600 dark:text-red-400">
      {t(`auth.errors.${error}`)}
      {detail && (
        <span className="mt-1 block break-words font-mono text-xs text-red-500/90 dark:text-red-400/80">{detail}</span>
      )}
    </p>
  );

  return (
    <div className="relative min-h-screen w-full grid md:grid-cols-[1.4fr_1fr] bg-white text-zinc-900 transition-colors dark:bg-zinc-900 dark:text-zinc-100 [--signin-surface:#ffffff] dark:[--signin-surface:#18181b]">
      {/* top right: the nav bar's theme button and language switcher */}
      <div className="absolute top-3 right-4 z-10 flex items-center gap-2">
        <Button
          onClick={toggleTheme}
          size="icon"
          variant="ghost"
          className={toolButton}
          aria-label={theme === "light" ? t("auth.darkMode") : t("auth.lightMode")}
          title={theme === "light" ? t("auth.darkMode") : t("auth.lightMode")}
        >
          {theme === "light" ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
        </Button>
        <LanguageSwitcher />
      </div>

      <section className="flex flex-col items-center justify-center gap-6 px-6 pt-20 pb-6 md:p-12">
        <div aria-hidden="true" className="flex w-full justify-center">
          <AethloCutoutLogo size="min(92%, 620px)" surface="var(--signin-surface)" />
        </div>
        {/* What Aethlo is: under the logo on wide screens */}
        <AboutAethlo className="hidden md:block" />
      </section>

      <section className="flex flex-col items-center justify-center px-5 pb-12 md:p-10">
        <div className="w-full max-w-sm rounded-2xl border border-zinc-200 bg-white p-8 shadow-sm dark:border-zinc-700 dark:bg-zinc-800">
          {step === "email" ? (
            <form onSubmit={send} noValidate className="flex flex-col gap-3">
              <h1 className="text-2xl font-bold">{t("auth.welcome")}</h1>
              <p className="mb-2 text-sm text-zinc-500 dark:text-zinc-400">{t("auth.intro")}</p>
              {notice && (
                <p
                  role="status"
                  className="mb-1 rounded-xl border border-[#4bb09a]/40 bg-[#4bb09a]/10 px-3 py-2 text-sm text-zinc-700 dark:text-zinc-200"
                >
                  {notice}
                </p>
              )}
              <label htmlFor="signin-email" className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
                {t("auth.email")}
              </label>
              <input
                id="signin-email"
                ref={emailRef}
                type="email"
                inputMode="email"
                autoComplete="email"
                placeholder={t("auth.emailPlaceholder")}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                aria-invalid={!!error}
                aria-describedby={error ? "signin-error" : undefined}
                disabled={busy}
                className={inputClass}
              />
              {errorLine}
              <Button type="submit" disabled={busy} className={`${primaryButton} mt-2`}>
                {busy && <Loader2 className="animate-spin" />}
                {busy ? t("auth.sending") : t("auth.sendCode")}
              </Button>
              {footnote && <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{footnote}</p>}
            </form>
          ) : (
            <form onSubmit={(e) => verify(code, e)} noValidate className="flex flex-col gap-3">
              <h1 className="text-2xl font-bold">{t("auth.checkEmail")}</h1>
              <p className="mb-2 text-sm text-zinc-500 dark:text-zinc-400">
                {t("auth.sentTo")}{" "}
                <strong className="font-semibold text-zinc-900 break-words dark:text-zinc-100">{email.trim()}</strong>
                {t("auth.sentToEnd")}
              </p>
              <label htmlFor="signin-code" className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
                {t("auth.code")}
              </label>
              <input
                id="signin-code"
                ref={codeRef}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]*"
                maxLength={maxLen}
                placeholder={"•".repeat(codeLength ?? 6)}
                value={code}
                onChange={(e) => {
                  const v = e.target.value.replace(/\D/g, "").slice(0, maxLen);
                  setCode(v);
                  if (codeLength && v.length === codeLength) verify(v);
                }}
                aria-invalid={!!error}
                aria-describedby={error ? "signin-error" : undefined}
                disabled={busy}
                className={`${inputClass} text-center font-mono text-xl tracking-[0.5em]`}
              />
              {errorLine}
              <Button type="submit" disabled={busy || !okLen(code)} className={`${primaryButton} mt-2`}>
                {busy && <Loader2 className="animate-spin" />}
                {busy ? t("auth.checking") : t("auth.signIn")}
              </Button>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-ml-2 h-9 text-zinc-600 dark:text-zinc-400"
                  onClick={() => {
                    setStep("email");
                    setError("");
                    setCode("");
                  }}
                  disabled={busy}
                >
                  <ArrowLeft />
                  {t("auth.otherEmail")}
                </Button>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-9 px-0 text-[#4bb09a]"
                  onClick={() => send()}
                  disabled={busy || wait > 0}
                >
                  {wait > 0 ? t("auth.resendIn", { count: wait }) : t("auth.resend")}
                </Button>
              </div>
            </form>
          )}
        </div>
        {/* phones: below the card, so the card stays near the top */}
        <AboutAethlo className="mt-8 md:hidden" />
      </section>
    </div>
  );
};

/** A few lines on what Aethlo is, for first-time visitors. */
const AboutAethlo = ({ className = "" }: { className?: string }) => {
  const { t } = useTranslation();
  const prefix = "font-semibold not-italic text-[#3a9a85] dark:text-[#5cc4ad]";
  return (
    <div className={`w-full max-w-xl text-center md:text-left ${className}`}>
      <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">{t("auth.about.title")}</h2>
      <p className="mt-1.5 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">{t("auth.about.body")}</p>
      <p className="mt-2 text-xs italic leading-relaxed text-zinc-500 dark:text-zinc-400">
        <strong className={prefix}>Aeth-</strong> {t("auth.about.aeth")}
        {" · "}
        <strong className={prefix}>-lo</strong> {t("auth.about.lo")}
      </p>
      <IntroVideoButton className="mt-4" />
    </div>
  );
};
