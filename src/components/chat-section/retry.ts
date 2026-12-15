import type { ChatMode } from "@/types/plan";
import type { Message } from "@/store/useChatStore";

// "Retry" after Stop. A stopped turn is never stored, so the backend has no
// record of the question; a bare "retry" would reach it as a new question
// with nothing to refer to. So the browser answers it: when the latest answer
// was stopped and the user types a short retry phrase (or presses Retry on the
// stopped answer), the stopped question is sent again.

const RETRY_PHRASES = new Set([
  // English
  "retry", "try again", "again", "redo", "rerun", "re-run", "run again", "do it again", "one more time",
  "continue", "go on", "resume", "keep going", "carry on", "please retry", "retry please", "try again please",
  "please try again", "please continue", "continue please", "start again", "restart",
  // Thai
  "ลองใหม่", "ลองอีกครั้ง", "ลองใหม่อีกครั้ง", "ทำใหม่", "อีกครั้ง", "ตอบใหม่", "ถามใหม่", "ต่อ", "ทำต่อ",
  "ไปต่อ", "ตอบต่อ", "เริ่มใหม่", "ลองใหม่หน่อย", "ลองอีกที", "ช่วยลองใหม่", "ขอใหม่",
]);

/** "Retry!", "try again please", "ลองใหม่ครับ" → true; real questions → false. */
export function isRetryPhrase(text: string): boolean {
  const s = text
    .toLowerCase()
    .replace(/[\s\u200b]+/g, " ")
    .replace(/[.!?,;:'"()…~。！？]+/g, "")
    .trim()
    // Thai polite endings
    .replace(/\s*(ครับ|ค่ะ|คะ|นะ|จ้า|จ้ะ|หน่อย)+$/u, "")
    .trim();
  return s.length > 0 && s.length <= 30 && RETRY_PHRASES.has(s);
}

export interface StoppedTurn {
  question: string;
  mode: ChatMode;
  /** id of the stopped assistant message. */
  answerId: string;
}

/** The latest turn, if its answer was stopped: its question and mode. */
export function lastStoppedTurn(messages: Message[]): StoppedTurn | null {
  const last = messages[messages.length - 1];
  const prev = messages[messages.length - 2];
  if (!last || !prev || last.role !== "assistant" || !last.stopped || prev.role !== "user") return null;
  return { question: prev.content, mode: prev.mode ?? "ask", answerId: last.id };
}
