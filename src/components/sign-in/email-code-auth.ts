import { confirmSignIn, signIn } from "aws-amplify/auth";

/**
 * Passwordless email one-time code sign-in (Amplify Gen 2 / Cognito "USER_AUTH").
 * The two calls the sign-in page needs; swap in a stand-in for tests or previews.
 */
export interface EmailCodeAuth {
  /** Start sign-in and email a code. "done" if the person is already signed in. */
  sendCode(email: string): Promise<"code-sent" | "done">;
  /** Check the code. true once signed in. */
  verifyCode(code: string): Promise<boolean>;
}

export const amplifyEmailCodeAuth: EmailCodeAuth = {
  async sendCode(email) {
    try {
      let { nextStep } = await signIn({
        username: email.trim().toLowerCase(),
        options: { authFlowType: "USER_AUTH", preferredChallenge: "EMAIL_OTP" },
      });
      // if the pool offers several first factors, pick email code explicitly
      if (nextStep.signInStep === "CONTINUE_SIGN_IN_WITH_FIRST_FACTOR_SELECTION") {
        ({ nextStep } = await confirmSignIn({ challengeResponse: "EMAIL_OTP" }));
      }
      if (nextStep.signInStep === "DONE") return "done";
      if (nextStep.signInStep === "CONFIRM_SIGN_IN_WITH_EMAIL_CODE") return "code-sent";
      throw Object.assign(new Error(`Unexpected sign-in step: ${nextStep.signInStep}`), { name: "UnexpectedStep" });
    } catch (e) {
      if ((e as Error).name === "UserAlreadyAuthenticatedException") return "done";
      throw e;
    }
  },
  async verifyCode(code) {
    const { nextStep } = await confirmSignIn({ challengeResponse: code });
    return nextStep.signInStep === "DONE";
  },
};

/** Cognito error names that have their own message under auth.errors.* in the locale files. */
export const KNOWN_ERRORS = [
  "InvalidEmail",
  "UserNotFoundException",
  "CodeMismatchException",
  "ExpiredCodeException",
  "NotAuthorizedException",
  "LimitExceededException",
  "TooManyRequestsException",
  "TooManyFailedAttemptsException",
  "UserNotConfirmedException",
  "NetworkError",
  "AuthUserPoolException",
] as const;

export const errorKey = (e: unknown): string => {
  const n = (e as Error)?.name;
  return (KNOWN_ERRORS as readonly string[]).includes(n) ? n : "Unknown";
};

/**
 * The raw error as "Name: message", shown under the friendly message for
 * errors without their own text, so they are never swallowed.
 */
export const errorDetail = (e: unknown): string => {
  const err = e as { name?: string; message?: string } | undefined;
  const name = err?.name || "Error";
  const message = err?.message || String(e);
  return message && message !== name ? `${name}: ${message}` : name;
};
