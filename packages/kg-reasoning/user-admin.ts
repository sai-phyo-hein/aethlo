import {
    CognitoIdentityProviderClient,
    ListUsersCommand,
    ListUsersInGroupCommand,
    AdminCreateUserCommand,
    AdminDeleteUserCommand,
    AdminAddUserToGroupCommand,
    AdminRemoveUserFromGroupCommand,
    AdminEnableUserCommand,
    AdminDisableUserCommand,
    AdminUserGlobalSignOutCommand,
    DescribeUserPoolCommand,
    type UserType,
} from "@aws-sdk/client-cognito-identity-provider";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { getCaller, ADMIN_GROUP } from "./auth";
import {
    ensureIdentity,
    loadSesState,
    removeIdentity,
    resendVerification,
    senderFromEmailConfiguration,
    verificationOf,
    type EmailVerification,
    type SesState,
} from "./ses-identities";

// Admin-only API for the sign-in whitelist: the users of the Cognito user pool
// ARE the whitelist (self sign-up is off), so "allow this email to sign in"
// means "create this user". Non-streaming Function URL, same request shape as
// ChatHistory: POST { action, ... }.
//
//   list                                  -> { users: ManagedUser[] }
//   add        { email, role? }           -> { user: ManagedUser }   409 if already there
//   setRole    { username, role }         -> { user: ManagedUser }
//   setEnabled { username, enabled }      -> { user: ManagedUser }
//   remove     { username }               -> { removed: true }
//   resendVerification { username }       -> { user: ManagedUser }
//
// SES sandbox: Cognito can only email codes to verified SES identities, so
// adding a user also creates their SES email identity (SES sends them a
// verification link), each user carries emailVerification, and removing a
// user removes their identity (never the sender's). See ses-identities.ts.
//
// role is "user" or "admin" (= member of the `admins` group).
// Disabling blocks sign-in and signs the user out everywhere (refresh tokens
// revoked); a token they already hold stays valid until it expires (ID token
// lifetime, 60 min in manual.md).
//
// The caller must present a valid ID token from the `admins` group; this is
// checked here on every call (hiding the menu in the UI is not security).
// Nobody can change their own role, disable or remove themselves, so the
// admin using the dialog always keeps access.

const userPoolId = process.env.COGNITO_USER_POOL_ID ?? "";
// The pool's region is the prefix of its id ("ap-southeast-1_AbC123").
const cognito = new CognitoIdentityProviderClient({ region: userPoolId.split("_")[0] || undefined });
// Cognito sends the codes through SES in the same region (docs/quickstart.sh).
const ses = new SESv2Client({ region: process.env.SES_REGION || userPoolId.split("_")[0] || undefined });

const HEADERS = { "Content-Type": "application/json" }; // CORS comes from the Function URL layer

function json(statusCode: number, payload: unknown) {
    return { statusCode, headers: HEADERS, body: JSON.stringify(payload) };
}

interface FunctionUrlEvent {
    body: string | null;
    isBase64Encoded?: boolean;
    headers?: Record<string, string | undefined>;
    requestContext?: { http?: { method?: string } };
}

type Role = "user" | "admin";
const isRole = (r: unknown): r is Role => r === "user" || r === "admin";

export interface ManagedUser {
    username: string;
    email: string;
    status: string;
    enabled: boolean;
    createdAt: string;
    isAdmin: boolean;
    /** Whether SES will deliver their sign-in code; absent when SES could not be read. */
    emailVerification?: EmailVerification;
}

/** SES state, or null when it cannot be read (the list still works without it). */
async function sesState(): Promise<SesState | null> {
    try {
        return await loadSesState(ses);
    } catch (e) {
        console.warn("[UserAdmin] Could not read SES identities:", e);
        return null;
    }
}

function withVerification(u: ManagedUser, state: SesState | null): ManagedUser {
    return state && u.email ? { ...u, emailVerification: verificationOf(u.email, state) } : u;
}

let senderCache: string | null | undefined;
/** The pool's From address, which must never lose its SES identity. */
async function senderAddress(): Promise<string | null> {
    if (senderCache !== undefined) return senderCache;
    try {
        const res = await cognito.send(new DescribeUserPoolCommand({ UserPoolId: userPoolId }));
        senderCache = senderFromEmailConfiguration(res.UserPool?.EmailConfiguration);
    } catch (e) {
        console.warn("[UserAdmin] Could not read the pool's sender address:", e);
        return null; // not cached: try again next time
    }
    return senderCache;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function toManaged(u: UserType, admins: Set<string>): ManagedUser {
    const email = u.Attributes?.find((a) => a.Name === "email")?.Value ?? "";
    return {
        username: u.Username ?? "",
        email,
        status: u.UserStatus ?? "UNKNOWN",
        enabled: u.Enabled ?? true,
        createdAt: u.UserCreateDate ? new Date(u.UserCreateDate).toISOString() : "",
        isAdmin: admins.has(u.Username ?? ""),
    };
}

async function listAdmins(): Promise<Set<string>> {
    const names = new Set<string>();
    let next: string | undefined;
    do {
        const res = await cognito.send(
            new ListUsersInGroupCommand({ UserPoolId: userPoolId, GroupName: ADMIN_GROUP, NextToken: next })
        );
        for (const u of res.Users ?? []) if (u.Username) names.add(u.Username);
        next = res.NextToken;
    } while (next);
    return names;
}

async function listUsers(): Promise<ManagedUser[]> {
    const admins = await listAdmins();
    const users: ManagedUser[] = [];
    let next: string | undefined;
    do {
        const res = await cognito.send(
            new ListUsersCommand({ UserPoolId: userPoolId, Limit: 60, PaginationToken: next })
        );
        for (const u of res.Users ?? []) users.push(toManaged(u, admins));
        next = res.PaginationToken;
    } while (next);
    users.sort((a, b) => a.email.localeCompare(b.email));
    return users;
}

async function getManaged(username: string): Promise<ManagedUser> {
    const res = await cognito.send(
        new ListUsersCommand({ UserPoolId: userPoolId, Filter: `username = "${username.replace(/"/g, "")}"`, Limit: 1 })
    );
    const u = res.Users?.[0];
    if (!u) throw Object.assign(new Error("User not found"), { name: "UserNotFoundException" });
    return toManaged(u, await listAdmins());
}

async function setRole(username: string, role: Role): Promise<void> {
    const Cmd = role === "admin" ? AdminAddUserToGroupCommand : AdminRemoveUserFromGroupCommand;
    await cognito.send(new Cmd({ UserPoolId: userPoolId, Username: username, GroupName: ADMIN_GROUP }));
}

function errorName(e: unknown): string {
    return e && typeof e === "object" && "name" in e ? String((e as { name: unknown }).name) : "";
}

export const handler = async (event: FunctionUrlEvent) => {
    if (event.requestContext?.http?.method === "OPTIONS") return json(200, { ok: true });
    if (!userPoolId) return json(500, { error: "COGNITO_USER_POOL_ID not set" });

    const caller = await getCaller(event.headers);
    if (!caller) return json(401, { error: "Unauthorized", code: "Unauthorized" });
    if (!caller.isAdmin) return json(403, { error: "Admins only", code: "Forbidden" });

    let body: Record<string, unknown> = {};
    try {
        const raw = event.body
            ? event.isBase64Encoded
                ? Buffer.from(event.body, "base64").toString("utf-8")
                : event.body
            : "{}";
        const parsed = JSON.parse(raw);
        body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
        return json(400, { error: "Invalid JSON body" });
    }

    try {
        const action = body.action;

        if (action === "list") {
            const [users, state] = await Promise.all([listUsers(), sesState()]);
            return json(200, { users: users.map((u) => withVerification(u, state)), sesSandbox: state?.sandbox ?? null });
        }

        if (action === "add") {
            const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
            if (!EMAIL_RE.test(email) || email.length > 254) {
                return json(400, { error: "Invalid email", code: "InvalidEmail" });
            }
            try {
                // No TemporaryPassword: with email OTP on, the user is created
                // straight into CONFIRMED and can sign in with a code at once.
                // email_verified=true is required for Cognito to send the code.
                // SUPPRESS: no invitation email; the person just goes to the
                // sign-in page.
                const res = await cognito.send(
                    new AdminCreateUserCommand({
                        UserPoolId: userPoolId,
                        Username: email,
                        UserAttributes: [
                            { Name: "email", Value: email },
                            { Name: "email_verified", Value: "true" },
                        ],
                        MessageAction: "SUPPRESS",
                    })
                );
                const role: Role = isRole(body.role) ? body.role : "user";
                const created = res.User ?? {};
                if (role === "admin" && created.Username) await setRole(created.Username, "admin");
                console.log(`[UserAdmin] ${caller.email} added ${email} as ${role}`);
                const user = toManaged(created, new Set(role === "admin" && created.Username ? [created.Username] : []));
                // SES sandbox: send them the verification link now. A failure
                // here doesn't undo the add; the list shows "missing" and the
                // admin can resend.
                let emailVerification: EmailVerification | undefined;
                try {
                    emailVerification = await ensureIdentity(ses, email);
                    if (emailVerification === "pending") console.log(`[UserAdmin] SES verification link sent to ${email}`);
                } catch (e) {
                    console.error(`[UserAdmin] Could not create the SES identity for ${email}:`, e);
                    emailVerification = "missing";
                }
                return json(200, { user: { ...user, emailVerification } });
            } catch (e) {
                if (errorName(e) === "UsernameExistsException") {
                    return json(409, { error: "User already exists", code: "UserExists" });
                }
                throw e;
            }
        }

        // Everything below targets one existing user, never the caller.
        if (action === "resendVerification") {
            const username = typeof body.username === "string" ? body.username : "";
            if (!username) return json(400, { error: "username required" });
            try {
                const user = await getManaged(username);
                const emailVerification = await resendVerification(ses, user.email);
                console.log(`[UserAdmin] ${caller.email} resent the SES verification link to ${user.email}`);
                return json(200, { user: { ...user, emailVerification } });
            } catch (e) {
                if (errorName(e) === "UserNotFoundException") return json(404, { error: "User not found", code: "UserNotFound" });
                console.error("[UserAdmin] Resend failed:", e);
                return json(502, { error: "Could not send the verification email", code: "SesFailed" });
            }
        }

        if (action === "setRole" || action === "setEnabled" || action === "remove") {
            const username = typeof body.username === "string" ? body.username : "";
            if (!username) return json(400, { error: "username required" });
            if (username === caller.username || username === caller.userId) {
                return json(400, { error: "You can't change your own account here", code: "CannotChangeSelf" });
            }
            try {
                if (action === "setRole") {
                    if (!isRole(body.role)) return json(400, { error: "role must be user or admin" });
                    await setRole(username, body.role);
                    console.log(`[UserAdmin] ${caller.email} set ${username} to ${body.role}`);
                    return json(200, { user: withVerification(await getManaged(username), await sesState()) });
                }
                if (action === "setEnabled") {
                    if (typeof body.enabled !== "boolean") return json(400, { error: "enabled must be true or false" });
                    if (body.enabled) {
                        await cognito.send(new AdminEnableUserCommand({ UserPoolId: userPoolId, Username: username }));
                    } else {
                        await cognito.send(new AdminDisableUserCommand({ UserPoolId: userPoolId, Username: username }));
                        // also end their current sessions (revokes refresh tokens)
                        await cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: userPoolId, Username: username }));
                    }
                    console.log(`[UserAdmin] ${caller.email} ${body.enabled ? "enabled" : "disabled"} ${username}`);
                    return json(200, { user: withVerification(await getManaged(username), await sesState()) });
                }
                const gone = await getManaged(username).catch(() => null);
                await cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }));
                console.log(`[UserAdmin] ${caller.email} removed ${username}`);
                // Their SES identity goes too (never the sender's). Best effort.
                if (gone?.email) {
                    try {
                        if (await removeIdentity(ses, gone.email, await senderAddress())) {
                            console.log(`[UserAdmin] Removed the SES identity of ${gone.email}`);
                        }
                    } catch (e) {
                        console.warn(`[UserAdmin] Could not remove the SES identity of ${gone.email}:`, e);
                    }
                }
                return json(200, { removed: true });
            } catch (e) {
                if (errorName(e) === "UserNotFoundException") {
                    if (action === "remove") return json(200, { removed: true }); // already gone is fine
                    return json(404, { error: "User not found", code: "UserNotFound" });
                }
                throw e;
            }
        }

        return json(400, { error: `Unknown action: ${String(action)}` });
    } catch (e) {
        console.error("[UserAdmin] Failed:", e);
        return json(500, { error: "Internal error", code: "Unknown" });
    }
};
