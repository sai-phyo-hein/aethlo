/**
 * SES email identities for the sign-in whitelist.
 *
 * While the AWS account's SES is in its sandbox, Cognito can only email a
 * sign-in code to an address that is a verified SES identity. Before this,
 * every new user had to be verified by hand from the CLI
 * (`aws sesv2 create-email-identity ...`). The UserAdmin function now does it
 * when an admin adds someone: SES emails them a verification link, and the
 * Manage Users list shows where each person stands.
 *
 * - Out of the sandbox (production access), nothing is needed: every user
 *   shows "not_needed" and no identities are created or removed.
 * - An address whose domain is a verified SES domain identity is covered by
 *   the domain: "verified", and no address identity is made for it.
 * - The sender identity (the From address in the pool's email settings) is
 *   never removed, even if its user is.
 *
 * The SES client is passed in so this is unit-tested with a fake.
 */

import {
    CreateEmailIdentityCommand,
    DeleteEmailIdentityCommand,
    GetAccountCommand,
    ListEmailIdentitiesCommand,
    type SESv2Client,
} from "@aws-sdk/client-sesv2";

/** What the Manage Users list shows for a user's email. */
export type EmailVerification = "verified" | "pending" | "failed" | "missing" | "not_needed";

type SesLike = Pick<SESv2Client, "send">;

export interface SesState {
    /** False once the account has SES production access: nothing to verify. */
    sandbox: boolean;
    /** Lower-cased identity name -> SES VerificationStatus. */
    identities: Map<string, string>;
}

function errorName(e: unknown): string {
    return e && typeof e === "object" && "name" in e ? String((e as { name: unknown }).name) : "";
}

export async function loadSesState(ses: SesLike): Promise<SesState> {
    const account = await ses.send(new GetAccountCommand({}));
    const sandbox = !account.ProductionAccessEnabled;
    const identities = new Map<string, string>();
    if (!sandbox) return { sandbox, identities };
    let next: string | undefined;
    do {
        const res = await ses.send(new ListEmailIdentitiesCommand({ PageSize: 1000, NextToken: next }));
        for (const id of res.EmailIdentities ?? []) {
            if (id.IdentityName) identities.set(id.IdentityName.toLowerCase(), id.VerificationStatus ?? "NOT_STARTED");
        }
        next = res.NextToken;
    } while (next);
    return { sandbox, identities };
}

export function verificationOf(email: string, state: SesState): EmailVerification {
    if (!state.sandbox) return "not_needed";
    const addr = email.toLowerCase();
    const domain = addr.split("@")[1] ?? "";
    if (domain && state.identities.get(domain) === "SUCCESS") return "verified";
    const status = state.identities.get(addr);
    if (!status) return "missing";
    if (status === "SUCCESS") return "verified";
    if (status === "FAILED") return "failed";
    // PENDING, NOT_STARTED, TEMPORARY_FAILURE: still waiting on the link.
    return "pending";
}

/**
 * Make sure SES will deliver codes to this address: in the sandbox, create
 * its identity (SES emails the verification link). Returns the new status.
 */
export async function ensureIdentity(ses: SesLike, email: string, state?: SesState): Promise<EmailVerification> {
    const s = state ?? (await loadSesState(ses));
    const now = verificationOf(email, s);
    if (now === "not_needed" || now === "verified" || now === "pending") return now;
    try {
        await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: email.toLowerCase() }));
    } catch (e) {
        if (errorName(e) !== "AlreadyExistsException") throw e;
    }
    return "pending";
}

/**
 * Send the verification link again: SES has no "resend", so a pending or
 * failed address identity is deleted and created again.
 */
export async function resendVerification(ses: SesLike, email: string): Promise<EmailVerification> {
    const state = await loadSesState(ses);
    const now = verificationOf(email, state);
    if (now === "not_needed" || now === "verified") return now;
    if (now !== "missing") {
        await ses.send(new DeleteEmailIdentityCommand({ EmailIdentity: email.toLowerCase() })).catch((e) => {
            if (errorName(e) !== "NotFoundException") throw e;
        });
    }
    await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: email.toLowerCase() }));
    return "pending";
}

/**
 * Remove the address identity of a user who was removed, unless it is the
 * sender (or there is none). Never touches domain identities.
 */
export async function removeIdentity(ses: SesLike, email: string, sender: string | null): Promise<boolean> {
    const addr = email.toLowerCase();
    if (!addr.includes("@") || (sender && addr === sender.toLowerCase())) return false;
    try {
        await ses.send(new DeleteEmailIdentityCommand({ EmailIdentity: addr }));
        return true;
    } catch (e) {
        if (errorName(e) === "NotFoundException") return false;
        throw e;
    }
}

/** The From address in the pool's email settings ("Name <a@b>" or its SourceArn). */
export function senderFromEmailConfiguration(cfg: { From?: string; SourceArn?: string } | undefined): string | null {
    const from = cfg?.From ? /<([^>]+)>/.exec(cfg.From)?.[1] ?? cfg.From : "";
    if (from.includes("@")) return from.trim().toLowerCase();
    const arnId = cfg?.SourceArn?.split(":identity/")[1];
    return arnId && arnId.includes("@") ? arnId.toLowerCase() : null;
}
