import { LAMBDA_URLS } from "../lambdaBackendUrls";
import { authHeaders } from "./lambda-chat";

export type Role = "user" | "admin";

/** A user allowed to sign in (a user of the Cognito pool). */
export interface ManagedUser {
  username: string;
  email: string;
  status: string;
  enabled: boolean;
  createdAt: string;
  isAdmin: boolean;
  /**
   * Whether SES will deliver their sign-in code (SES sandbox): "verified",
   * "pending" (link sent, not clicked yet), "failed", "missing" (no identity),
   * "not_needed" (SES has production access). Absent when SES couldn't be read.
   */
  emailVerification?: "verified" | "pending" | "failed" | "missing" | "not_needed";
}

/** Error codes the UserAdmin function returns; each has an admin.errors.* text. */
export type UserAdminErrorCode =
  | "InvalidEmail"
  | "UserExists"
  | "CannotChangeSelf"
  | "UserNotFound"
  | "Forbidden"
  | "Unauthorized"
  | "SesFailed"
  | "Unknown";

export class UserAdminError extends Error {
  constructor(public code: UserAdminErrorCode) {
    super(code);
  }
}

const KNOWN: UserAdminErrorCode[] = [
  "InvalidEmail",
  "UserExists",
  "CannotChangeSelf",
  "UserNotFound",
  "Forbidden",
  "Unauthorized",
  "SesFailed",
];

async function call<T>(payload: Record<string, unknown>): Promise<T> {
  const res = await fetch(LAMBDA_URLS.userAdmin, {
    method: "POST",
    headers: await authHeaders(),
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = KNOWN.includes(data?.code) ? (data.code as UserAdminErrorCode) : "Unknown";
    throw new UserAdminError(code);
  }
  return data as T;
}

export const listUsers = async (): Promise<ManagedUser[]> =>
  (await call<{ users: ManagedUser[] }>({ action: "list" })).users ?? [];

export const addUser = async (email: string, role: Role = "user"): Promise<ManagedUser> =>
  (await call<{ user: ManagedUser }>({ action: "add", email, role })).user;

/** Make someone an admin or a regular user. Takes effect at their next sign-in or token refresh. */
export const setRole = async (username: string, role: Role): Promise<ManagedUser> =>
  (await call<{ user: ManagedUser }>({ action: "setRole", username, role })).user;

/** Disable (blocks sign-in, signs out everywhere) or re-enable a user. */
export const setEnabled = async (username: string, enabled: boolean): Promise<ManagedUser> =>
  (await call<{ user: ManagedUser }>({ action: "setEnabled", username, enabled })).user;

export const removeUser = async (username: string): Promise<void> => {
  await call({ action: "remove", username });
};

/** Send the SES verification link again (SES sandbox). */
export const resendVerification = async (username: string): Promise<ManagedUser> =>
  (await call<{ user: ManagedUser }>({ action: "resendVerification", username })).user;

/** Pluggable for previews/tests: the dialog talks to this, not to fetch. */
export interface UserAdminApi {
  listUsers: typeof listUsers;
  addUser: typeof addUser;
  setRole: typeof setRole;
  setEnabled: typeof setEnabled;
  removeUser: typeof removeUser;
  resendVerification: typeof resendVerification;
}

export const userAdminApi: UserAdminApi = { listUsers, addUser, setRole, setEnabled, removeUser, resendVerification };
