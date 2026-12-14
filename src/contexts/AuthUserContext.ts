import { createContext, useContext } from "react";

/** The signed-in user, read from the Cognito ID token. */
export interface AuthUser {
  /** Cognito `sub`: what chat sessions are partitioned by on the backend. */
  userId: string;
  email: string;
  /** In the `admins` group. Only shows admin UI; the backend checks again. */
  isAdmin: boolean;
}

export const AuthUserContext = createContext<AuthUser | null>(null);

/** The signed-in user. Null outside <AuthGate>. */
export const useAuthUser = () => useContext(AuthUserContext);

