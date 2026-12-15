import { describe, it, expect } from "vitest";
import {
    ensureIdentity,
    loadSesState,
    removeIdentity,
    resendVerification,
    senderFromEmailConfiguration,
    verificationOf,
} from "./ses-identities";

/** A fake SES that records commands and keeps identities in a map. */
function fakeSes(opts: { production?: boolean; identities?: Record<string, string> } = {}) {
    const ids = new Map(Object.entries(opts.identities ?? {}));
    const calls: string[] = [];
    const err = (name: string) => Object.assign(new Error(name), { name });
    return {
        calls,
        ids,
        async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
            const name = cmd.constructor.name.replace(/Command$/, "");
            const id = String(cmd.input.EmailIdentity ?? "");
            calls.push(id ? `${name} ${id}` : name);
            switch (name) {
                case "GetAccount":
                    return { ProductionAccessEnabled: !!opts.production };
                case "ListEmailIdentities":
                    return { EmailIdentities: [...ids].map(([IdentityName, VerificationStatus]) => ({ IdentityName, VerificationStatus })) };
                case "CreateEmailIdentity":
                    if (ids.has(id)) throw err("AlreadyExistsException");
                    ids.set(id, "PENDING");
                    return {};
                case "DeleteEmailIdentity":
                    if (!ids.has(id)) throw err("NotFoundException");
                    ids.delete(id);
                    return {};
            }
            throw new Error(`unexpected ${name}`);
        },
    } as any;
}

describe("SES identities for sign-in", () => {
    it("reads each user's status, domains included", async () => {
        const ses = fakeSes({ identities: { "a@x.org": "SUCCESS", "b@x.org": "PENDING", "c@x.org": "FAILED", "cmu.ac.th": "SUCCESS" } });
        const s = await loadSesState(ses);
        expect(verificationOf("A@x.org", s)).toBe("verified");
        expect(verificationOf("b@x.org", s)).toBe("pending");
        expect(verificationOf("c@x.org", s)).toBe("failed");
        expect(verificationOf("d@x.org", s)).toBe("missing");
        expect(verificationOf("anyone@cmu.ac.th", s)).toBe("verified");
    });

    it("needs nothing once SES has production access", async () => {
        const ses = fakeSes({ production: true });
        expect(await ensureIdentity(ses, "new@x.org")).toBe("not_needed");
        expect(ses.calls).toEqual(["GetAccount"]);
    });

    it("creates the identity for a new address, once", async () => {
        const ses = fakeSes();
        expect(await ensureIdentity(ses, "New@X.org")).toBe("pending");
        expect(ses.ids.get("new@x.org")).toBe("PENDING");
        expect(await ensureIdentity(ses, "new@x.org")).toBe("pending");
        expect(ses.calls.filter((c: string) => c.startsWith("CreateEmailIdentity"))).toHaveLength(1);
    });

    it("does not create an identity for an address its verified domain covers", async () => {
        const ses = fakeSes({ identities: { "cmu.ac.th": "SUCCESS" } });
        expect(await ensureIdentity(ses, "someone@cmu.ac.th")).toBe("verified");
        expect(ses.calls.some((c: string) => c.startsWith("Create"))).toBe(false);
    });

    it("resends by deleting and recreating a pending or failed identity", async () => {
        const ses = fakeSes({ identities: { "b@x.org": "FAILED" } });
        expect(await resendVerification(ses, "b@x.org")).toBe("pending");
        expect(ses.calls).toContain("DeleteEmailIdentity b@x.org");
        expect(ses.calls).toContain("CreateEmailIdentity b@x.org");
        const ok = fakeSes({ identities: { "a@x.org": "SUCCESS" } });
        expect(await resendVerification(ok, "a@x.org")).toBe("verified");
        expect(ok.calls.some((c: string) => c.startsWith("Delete"))).toBe(false);
    });

    it("removes a user's identity but never the sender's", async () => {
        const ses = fakeSes({ identities: { "b@x.org": "SUCCESS", "admin@x.org": "SUCCESS" } });
        expect(await removeIdentity(ses, "b@x.org", "admin@x.org")).toBe(true);
        expect(await removeIdentity(ses, "Admin@x.org", "admin@x.org")).toBe(false);
        expect(await removeIdentity(ses, "gone@x.org", "admin@x.org")).toBe(false);
        expect([...ses.ids.keys()]).toEqual(["admin@x.org"]);
    });

    it("finds the sender in the pool's email settings", () => {
        expect(senderFromEmailConfiguration({ From: "Aethlo <Admin@x.org>" })).toBe("admin@x.org");
        expect(senderFromEmailConfiguration({ SourceArn: "arn:aws:ses:ap-southeast-1:1:identity/a@x.org" })).toBe("a@x.org");
        expect(senderFromEmailConfiguration(undefined)).toBe(null);
    });
});
