/**
 * Short "retry" / "try again" / "ลองใหม่" messages. A copy of the browser's
 * check (src/components/chat-section/retry.ts; the Lambdas are bundled apart
 * from the frontend). The browser already re-sends a stopped question; this
 * covers the rest, such as a retry after an answer that failed: the previous
 * stored question is run again instead of the bare word.
 */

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
