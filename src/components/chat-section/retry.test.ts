import { describe, it, expect } from "vitest";
import { isRetryPhrase, lastStoppedTurn } from "./retry";
import { isRetryPhrase as backendIsRetry } from "../../../packages/kg-reasoning/workflows/retry";
import type { Message } from "@/store/useChatStore";

const msg = (m: Partial<Message>): Message => ({ id: String(Math.random()), content: "", role: "user", timestamp: new Date(), ...m });

describe("isRetryPhrase", () => {
  it.each(["retry", "Retry!", "try again please", "  continue. ", "ลองใหม่", "ลองใหม่ครับ", "ลองอีกครั้งนะคะ", "ต่อ"])("%s is a retry", (s) => {
    expect(isRetryPhrase(s)).toBe(true);
    expect(backendIsRetry(s)).toBe(true);
  });
  it.each(["retry the survey in village 3", "Which villages lack water?", "continue with the land question", "", "ต่อไปหมู่บ้านไหนขาดน้ำ"])("%s is not", (s) => {
    expect(isRetryPhrase(s)).toBe(false);
  });
});

describe("lastStoppedTurn", () => {
  it("finds the question of a stopped latest answer", () => {
    const ms = [msg({ role: "assistant", content: "hi" }), msg({ content: "Which villages?", mode: "plan" }), msg({ role: "assistant", stopped: true, id: "a" })];
    expect(lastStoppedTurn(ms)).toEqual({ question: "Which villages?", mode: "plan", answerId: "a" });
  });
  it("is null when the latest answer was not stopped", () => {
    expect(lastStoppedTurn([msg({ content: "q" }), msg({ role: "assistant", content: "a" })])).toBeNull();
  });
});
