/**
 * Stop: the user pressed Stop while a turn was running. The browser drops
 * the stream at once and asks the ChatHistory Lambda to leave a stop marker
 * row for the request (see chat-history.ts "stop"). The ChatHandler checks
 * for that marker between pipeline steps and before the planner, and throws
 * StopRequestedError there, so the run halts after the step in progress and
 * the turn is not stored.
 */

/** chatTime of a request's stop marker. "0000_" rows are never turns. */
export const stopMarkerChatTime = (requestId: string) => `0000_stop#${requestId}`;

/** Rows with this chatTime prefix are bookkeeping (digest, stop markers). */
export const SENTINEL_PREFIX = "0000_";

export function isSentinelChatTime(chatTime: unknown): boolean {
    return typeof chatTime === "string" && chatTime.startsWith(SENTINEL_PREFIX);
}

export class StopRequestedError extends Error {
    constructor() {
        super("Stopped by the user");
        this.name = "StopRequestedError";
    }
}
