import { CognitoJwtVerifier } from "aws-jwt-verify";

// Who is calling a Function URL, taken from the Cognito ID token the web app
// sends as `Authorization: Bearer <idToken>`. The token's signature, expiry,
// issuer (our user pool) and audience (our app client) are all checked here,
// so a userId from this function can be trusted. Never trust a userId sent in
// the request body.
//
// Needs COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID in the function's
// environment (set in sst.config.ts). The verifier downloads the pool's public
// keys (JWKS) once and keeps them for warm invocations.

export interface Caller {
    /** Cognito `sub`: stable, never reused, the key chat rows are partitioned by. */
    userId: string;
    /** `cognito:username` (for email sign-in pools this is the same as userId). */
    username: string;
    email: string;
    groups: string[];
    isAdmin: boolean;
}

export const ADMIN_GROUP = "admins";

function makeVerifier() {
    const userPoolId = process.env.COGNITO_USER_POOL_ID;
    const clientId = process.env.COGNITO_CLIENT_ID;
    if (!userPoolId || !clientId) {
        throw new Error("COGNITO_USER_POOL_ID / COGNITO_CLIENT_ID not set");
    }
    return CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: "id" });
}

let verifier: ReturnType<typeof makeVerifier> | undefined;

/** Returns the verified caller, or null when the token is missing or invalid. */
export async function getCaller(
    headers: Record<string, string | undefined> | undefined
): Promise<Caller | null> {
    // Function URL events lower-case header names.
    const raw = headers?.authorization ?? headers?.Authorization;
    const token = raw?.replace(/^Bearer\s+/i, "").trim();
    if (!token) return null;
    try {
        verifier ??= makeVerifier();
        const p = await verifier.verify(token);
        const groups = Array.isArray(p["cognito:groups"]) ? (p["cognito:groups"] as string[]) : [];
        return {
            userId: p.sub,
            username: String(p["cognito:username"] ?? p.sub),
            email: typeof p.email === "string" ? p.email : "",
            groups,
            isAdmin: groups.includes(ADMIN_GROUP),
        };
    } catch (e) {
        console.warn("[Auth] Rejected token:", e instanceof Error ? e.message : e);
        return null;
    }
}
