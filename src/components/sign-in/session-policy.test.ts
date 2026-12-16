import { describe, expect, it } from "vitest";
import { IDLE_TIMEOUT_MS, MAX_SESSION_MS, WARNING_MS, parseSignedOut, sessionState } from "./session-policy";

const MIN = 60 * 1000;
const signIn = 1_800_000_000_000;

describe("sessionState", () => {
  it("is active right after sign-in", () => {
    expect(sessionState(signIn, null, signIn + MIN)).toEqual({ kind: "active" });
  });

  it("warns in the last minute before the idle limit", () => {
    const s = sessionState(signIn, signIn, signIn + IDLE_TIMEOUT_MS - 30 * 1000);
    expect(s).toEqual({ kind: "warning", reason: "idle", msLeft: 30 * 1000 });
  });

  it("ends after the idle limit", () => {
    expect(sessionState(signIn, signIn + MIN, signIn + MIN + IDLE_TIMEOUT_MS)).toEqual({ kind: "ended", reason: "idle" });
  });

  it("keeps going while there is activity", () => {
    const now = signIn + 3 * 60 * MIN;
    expect(sessionState(signIn, now - 5 * MIN, now)).toEqual({ kind: "active" });
  });

  it("ignores activity recorded before this sign-in", () => {
    expect(sessionState(signIn, signIn - 24 * 60 * MIN, signIn + MIN)).toEqual({ kind: "active" });
  });

  it("ends at the absolute limit even when active", () => {
    const now = signIn + MAX_SESSION_MS;
    expect(sessionState(signIn, now - 1000, now)).toEqual({ kind: "ended", reason: "expired" });
  });

  it("warns before the absolute limit", () => {
    const now = signIn + MAX_SESSION_MS - WARNING_MS / 2;
    expect(sessionState(signIn, now, now)).toMatchObject({ kind: "warning", reason: "expired" });
  });

  it("ends a session found the next day (page reopened)", () => {
    expect(sessionState(signIn, signIn + MIN, signIn + 24 * 60 * MIN).kind).toBe("ended");
  });
});

describe("parseSignedOut", () => {
  it("reads the reason other tabs write", () => {
    expect(parseSignedOut(JSON.stringify({ reason: "idle", at: 1 }))).toBe("idle");
    expect(parseSignedOut(JSON.stringify({ reason: "manual", at: 1 }))).toBe("manual");
  });
  it("ignores junk", () => {
    expect(parseSignedOut(null)).toBeNull();
    expect(parseSignedOut("{")).toBeNull();
    expect(parseSignedOut(JSON.stringify({ reason: "x" }))).toBeNull();
  });
});
