import { describe, it, expect } from "vitest";
import { isSentinelChatTime, stopMarkerChatTime } from "./stop";

describe("stop markers", () => {
    it("are bookkeeping rows, like the digest, never turns", () => {
        expect(isSentinelChatTime(stopMarkerChatTime("123"))).toBe(true);
        expect(isSentinelChatTime("0000_digest")).toBe(true);
        expect(isSentinelChatTime("2026-12-15T10:00:00.000Z")).toBe(false);
        expect(isSentinelChatTime(undefined)).toBe(false);
    });

    it("sort before every real turn", () => {
        expect(stopMarkerChatTime("9999999999999") < "1970-01-01T00:00:00.000Z").toBe(true);
    });
});
