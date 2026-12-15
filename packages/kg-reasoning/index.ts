import { Context } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand, GetCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { runMultiAgentWorkflow } from "./workflows/multi-agent-workflow";
import { resetInvocationCache, getReasoningLLM } from "./utils/model-setup";
import type { ChatTurn, PreviousTurnContext } from "./workflows/state";
import { getCaller } from "./auth";
import { isRetryPhrase } from "./workflows/retry";
import { StopRequestedError, isSentinelChatTime, stopMarkerChatTime } from "./workflows/stop";
import { generatePlan, editPlan, parseStoredPlan, planFromClient, type CommunityPlan } from "./agents/planner";


interface CallerEvent {
    body: string;
    request_id: string;
    isBase64Encoded: boolean;
    headers?: Record<string, string | undefined>;
}

interface HttpResponseStream {
    write(chunk: string): void;
    end(): void;
}

declare const awslambda: {
    streamifyResponse(handler: (event: any, responseStream: HttpResponseStream, context: Context) => Promise<void>): any;
    HttpResponseStream: {
        from(stream: any, metadata: any): HttpResponseStream;
    };
};

// DynamoDB client for persisting chat turns. SST externalizes @aws-sdk/*, so
// the Lambda Node 20 runtime supplies these at runtime; the devDependency only
// provides types at build time. Reused across warm invocations.
const ddbDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// ---------------------------------------------------------------------------
// Debug mode — set DEBUG_MODE=true in Lambda environment variables to enable
// verbose streaming (model names, raw query, full workflow state, UUID arrays,
// error stack traces). In production leave unset or set to "false" — the UI
// gets everything it needs without any of the internal plumbing details.
// ---------------------------------------------------------------------------
const DEBUG_MODE = process.env.DEBUG_MODE === "true";

/**
 * Persist one chat turn to the ChatMessages table. Non-fatal by design: a
 * missing table name or a write error must never break the streamed answer.
 */
async function persistChatTurn(item: Record<string, unknown>): Promise<void> {
    const tableName = process.env.CHAT_TABLE_NAME;
    if (!tableName) {
        console.warn("[ChatStore] CHAT_TABLE_NAME not set; skipping chat-turn persist");
        return;
    }
    try {
        await ddbDocClient.send(new PutCommand({ TableName: tableName, Item: item }));
    } catch (e) {
        console.error("[ChatStore] Failed to persist chat turn:", e);
    }
}

// ---------------------------------------------------------------------------
// Chat history: fetched from DynamoDB directly, NOT supplied by the
// frontend. The frontend only sends chatSessionId; this Lambda is the
// single source of truth for what "history" means for a session, so a
// client can't accidentally (or deliberately) inject fabricated prior
// turns into the context the synthesizer sees.
//
// Mechanics: fetch the last FETCH_TURN_COUNT (15) real turns (oldest
// first, matching chat-history.ts's own QueryCommand shape), keep the
// most recent VERBATIM_TURN_COUNT (5) turns as-is, and condense everything
// older than that into ONE digest entry (role: "system", isDigest: true —
// see state.ts's ChatTurn). The digest is cached as a sentinel row in the
// same DynamoDB table (chatTime = DIGEST_CHAT_TIME) so a long-running
// session doesn't re-run an LLM summarization call on every single new
// message — only when the set of turns that should be in the digest has
// actually changed since the cached digest was built.
// ---------------------------------------------------------------------------

const FETCH_TURN_COUNT = 15;
const VERBATIM_TURN_COUNT = 5;

// Must match chat-history.ts's DIGEST_CHAT_TIME exactly — both files
// recognize/write the same sentinel row, but (per that file's own
// comment on its own DynamoDB client) handlers are bundled independently
// in this codebase, so the constant is duplicated rather than imported
// across handler boundaries.
const DIGEST_CHAT_TIME = "0000_digest";

interface RawChatRow {
    chatSessionId: string;
    chatTime: string;
    // Cognito `sub` of the session's owner. On every real turn row written
    // since sign-in was added; absent on the digest row and on older rows.
    userId?: string;
    userInput?: string;
    aiAnswer?: string;
    aggregatedS3Path?: string;
    digestText?: string;
    digestCoversUpToChatTime?: string;
    // "ask" | "plan" — absent on rows written before chat modes existed (= ask).
    mode?: string;
    // Plan-mode turns: the CommunityPlan built on that turn, as a JSON string.
    planJson?: string;
}

/**
 * Fetch the last FETCH_TURN_COUNT real turns (oldest-first) plus the
 * cached digest row (if any) for a session, in one query.
 */
async function fetchRecentRows(tableName: string, chatSessionId: string): Promise<RawChatRow[]> {
    const res = await ddbDocClient.send(
        new QueryCommand({
            TableName: tableName,
            KeyConditionExpression: "chatSessionId = :sid",
            ExpressionAttributeValues: { ":sid": chatSessionId },
            ScanIndexForward: false, // newest first, so Limit grabs the most recent rows
            Limit: FETCH_TURN_COUNT + 1, // +1 to allow for the digest sentinel row also matching
        })
    );
    return (res.Items ?? []) as RawChatRow[];
}

// Number of recent turns fetched specifically for the classify+expand
// pre-step's follow-up judgment — separate from FETCH_TURN_COUNT/
// fetchRecentRows (15 turns + digest cache, used only by the synthesizer
// later). This is a SMALL, FAST, separate query run at the very start,
// before the pipeline decides whether to run at all — it must not wait
// on or share a round trip with the heavier 15-turn fetch, since that one
// is deliberately NOT awaited until the synthesizer step (see
// chatHistoryPromise in multi-agent-workflow.ts).
const CLASSIFY_LOOKBACK_TURN_COUNT = 5;

/**
 * Fetch the last CLASSIFY_LOOKBACK_TURN_COUNT real turns (newest first) —
 * just enough for the classify+expand step to judge whether the current
 * question is a follow-up, including whether the MOST RECENT turn has an
 * aggregatedS3Path actually available to reuse if it is one.
 *
 * Returns an empty array for a brand-new session — the classify step
 * treats that as "not a follow-up" unconditionally (see
 * CLASSIFY_AND_EXPAND_SYSTEM_PROMPT's explicit rule).
 */
async function fetchClassifyLookback(chatSessionId: string): Promise<RawChatRow[]> {
    const tableName = process.env.CHAT_TABLE_NAME;
    if (!tableName) return [];

    try {
        const res = await ddbDocClient.send(
            new QueryCommand({
                TableName: tableName,
                KeyConditionExpression: "chatSessionId = :sid",
                ExpressionAttributeValues: { ":sid": chatSessionId },
                ScanIndexForward: false, // newest first
                Limit: CLASSIFY_LOOKBACK_TURN_COUNT + 1, // +1 in case the digest row also matches
            })
        );
        return ((res.Items ?? []) as RawChatRow[]).filter((r) => !isSentinelChatTime(r.chatTime));
    } catch (e) {
        console.error("[ChatHistory] Failed to fetch classify lookback rows:", e);
        return []; // Non-fatal — classify step will just treat this as no-history / not-a-followup
    }
}

/**
 * Summarize a set of older turns into one compact digest via a single LLM
 * call. The digest covers BOTH sides of each turn (what was asked, what
 * was answered) — framed as a neutral condensed record, not as something
 * either party "said" verbatim, since the synthesizer prompt treats this
 * as background context rather than a source of facts (see
 * synthesizer.ts's formatChatHistory and the "If Prior Conversation Is
 * Included" prompt rule).
 */
async function summarizeOlderTurns(
    turnsToSummarize: { userInput: string; aiAnswer: string }[]
): Promise<string> {
    const llmProvider = process.env.REASONING_PROVIDER || "openrouter";
    const model = process.env.SYNTHESIZER_MODEL || "anthropic/claude-3.5-sonnet";
    const llm = await getReasoningLLM(llmProvider, model, 0.1);

    const transcript = turnsToSummarize
        .map((t, i) => `Turn ${i + 1}:\nUser: ${t.userInput}\nAssistant: ${t.aiAnswer}`)
        .join("\n\n");

    const systemPrompt = `You condense older chat turns into a short, dense digest for use as background context in a later turn of the SAME conversation.

Preserve: topics discussed, specific named entities/places/things mentioned, and what was concluded or answered for each. Do not preserve exact wording — compress aggressively.
Do not add an introduction or conclusion sentence; output only the condensed content itself, as neutral statements (e.g. "Discussed X; established that Y.") rather than first-person or dialogue form, since this will be read as background context, not as something either party said verbatim.
Keep it under 150 words regardless of how many turns are given.`;

    const messages = [
        new SystemMessage({ content: systemPrompt }),
        new HumanMessage({ content: transcript }),
    ];

    const response = await llm.invoke(messages);
    return ((response.content as string) || "").trim();
}

/**
 * Build the ChatTurn[] the workflow actually uses: a leading digest entry
 * (if there were turns old enough to need one) followed by the most
 * recent VERBATIM_TURN_COUNT turns verbatim.
 *
 * Returns an empty array for a brand-new session (no prior rows).
 */
async function fetchChatContext(chatSessionId: string): Promise<ChatTurn[]> {
    const tableName = process.env.CHAT_TABLE_NAME;
    if (!tableName) {
        console.warn("[ChatHistory] CHAT_TABLE_NAME not set; proceeding with no history");
        return [];
    }

    let rows: RawChatRow[];
    try {
        rows = await fetchRecentRows(tableName, chatSessionId);
    } catch (e) {
        console.error("[ChatHistory] Failed to fetch chat history:", e);
        return []; // Non-fatal — a fresh-context answer is better than failing the request
    }

    if (rows.length === 0) return [];

    // DynamoDB returned newest-first (ScanIndexForward: false) — separate
    // the digest sentinel row, then sort the real turns back to oldest-first
    // for natural reading order.
    const digestRow = rows.find((r) => r.chatTime === DIGEST_CHAT_TIME);
    const realRows = rows
        .filter((r) => !isSentinelChatTime(r.chatTime))
        .sort((a, b) => a.chatTime.localeCompare(b.chatTime));

    if (realRows.length <= VERBATIM_TURN_COUNT) {
        // Nothing old enough to need a digest yet — every real row fits
        // within the verbatim window.
        return rowsToVerbatimTurns(realRows);
    }

    const olderRows = realRows.slice(0, realRows.length - VERBATIM_TURN_COUNT);
    const recentRows = realRows.slice(realRows.length - VERBATIM_TURN_COUNT);

    // Cache key: the chatTime of the LAST row that should be in the
    // digest. If the cached digest already covers exactly up to that
    // chatTime, the set of "older" rows hasn't changed since it was
    // built — reuse it. Any new turn shifts this boundary forward, so a
    // stale cache is detected by simple inequality, no version counters
    // needed.
    const digestBoundary = olderRows[olderRows.length - 1].chatTime;

    let digestText: string;
    if (digestRow?.digestText && digestRow.digestCoversUpToChatTime === digestBoundary) {
        digestText = digestRow.digestText;
    } else {
        console.log(`[ChatHistory] Cache miss or stale (covers up to ${digestRow?.digestCoversUpToChatTime ?? "none"}, need ${digestBoundary}) — summarizing ${olderRows.length} older turn(s)`);
        try {
            digestText = await summarizeOlderTurns(
                olderRows.map((r) => ({ userInput: r.userInput || "", aiAnswer: r.aiAnswer || "" }))
            );
        } catch (e) {
            console.error("[ChatHistory] Digest summarization failed, proceeding without older-turn context:", e);
            digestText = "";
        }

        if (digestText) {
            // Cache for next time — best-effort, never blocks the response.
            try {
                await ddbDocClient.send(new PutCommand({
                    TableName: tableName,
                    Item: {
                        chatSessionId,
                        chatTime: DIGEST_CHAT_TIME,
                        digestText,
                        digestCoversUpToChatTime: digestBoundary,
                    },
                }));
            } catch (e) {
                console.error("[ChatHistory] Failed to cache digest (non-fatal):", e);
            }
        }
    }

    const turns: ChatTurn[] = [];
    if (digestText) {
        turns.push({ role: "system", content: digestText, isDigest: true });
    }
    turns.push(...rowsToVerbatimTurns(recentRows));
    return turns;
}

/** Expand {userInput, aiAnswer} rows into [user, assistant] ChatTurn pairs. */
function rowsToVerbatimTurns(rows: RawChatRow[]): ChatTurn[] {
    const turns: ChatTurn[] = [];
    for (const row of rows) {
        if (row.userInput) turns.push({ role: "user", content: row.userInput });
        if (row.aiAnswer) turns.push({ role: "assistant", content: row.aiAnswer });
    }
    return turns;
}

/** Ends the stream with one NDJSON error line and the given HTTP status. */
function endWithError(stream: HttpResponseStream, statusCode: number, message: string): void {
    const out = awslambda.HttpResponseStream.from(stream, {
        statusCode,
        headers: { "Content-Type": "application/x-ndjson" },
    });
    out.write(JSON.stringify({ type: "error", message }) + "\n");
    out.end();
}

/**
 * Edit mode: apply the user's chat instruction to the current plan (no
 * retrieval, one LLM call), stream a short reply and the new plan, and store
 * the turn like any other so the edit shows in the chat history and the plan
 * comes back when the session is reopened.
 */
async function runPlanEdit(p: {
    responseStream: HttpResponseStream;
    requestId?: string;
    chatSessionId: string;
    chatTime: string;
    userId: string;
    userMessage: string;
    plan: CommunityPlan | null;
    chatHistoryPromise: Promise<ChatTurn[]>;
    llmProvider: string;
    llmModel: string;
    pad: string;
    shouldStop: () => Promise<boolean>;
}): Promise<void> {
    const { responseStream, requestId, chatTime, pad } = p;
    const write = (o: Record<string, unknown>, padded = false) =>
        responseStream.write(JSON.stringify({ requestId, chatTime, ...o }) + (padded ? pad : "") + "\n");

    if (!p.plan) {
        write({ type: "response", data: { answer: noPlanToEdit(p.userMessage) } });
        write({ type: "plan_error" });
        return;
    }

    write({ type: "plan_start" }, true);
    const result = await editPlan({
        instruction: p.userMessage,
        plan: p.plan,
        chatHistory: await p.chatHistoryPromise.catch(() => []),
        llmProvider: p.llmProvider,
        llmModel: p.llmModel,
    });
    if (await p.shouldStop()) {
        write({ type: "stopped" });
        return; // stopped: the edit is dropped and not stored
    }
    const thai = /[\u0E00-\u0E7F]/.test(p.userMessage);
    const answer = result
        ? result.reply || (thai ? `อัปเดตแผนแล้ว (v${result.plan.version})` : `Updated the plan (v${result.plan.version}).`)
        : thai
          ? "แก้ไขแผนไม่สำเร็จในครั้งนี้ ลองพิมพ์คำสั่งใหม่อีกครั้ง"
          : "I could not apply that change this time. Try rephrasing the instruction.";
    write({ type: "response", data: { answer } });
    write(result ? { type: "plan", plan: result.plan } : { type: "plan_error" });

    await persistChatTurn({
        chatSessionId: p.chatSessionId,
        userId: p.userId,
        chatTime,
        userInput: p.userMessage,
        aiAnswer: answer,
        mode: "edit",
        ...(result ? { planJson: JSON.stringify(result.plan) } : {}),
    });
}

function noPlanToEdit(userMessage: string): string {
    return /[\u0E00-\u0E7F]/.test(userMessage)
        ? "ยังไม่มีแผนให้แก้ไข เปลี่ยนเป็นโหมดวางแผนเพื่อสร้างแผนก่อน"
        : "There is no plan to edit yet. Switch to Plan mode to build one first.";
}

/**
 * Whether the user pressed Stop on this request: the ChatHistory Lambda's
 * "stop" action leaves a marker row (see workflows/stop.ts). Once seen, the
 * answer is remembered and the marker removed.
 */
function stopChecker(chatSessionId: string, requestId?: string): () => Promise<boolean> {
    const tableName = process.env.CHAT_TABLE_NAME;
    if (!tableName || !requestId) return async () => false;
    const key = { chatSessionId, chatTime: stopMarkerChatTime(requestId) };
    let stopped = false;
    return async () => {
        if (stopped) return true;
        try {
            const res = await ddbDocClient.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }));
            if (res.Item) {
                stopped = true;
                await ddbDocClient.send(new DeleteCommand({ TableName: tableName, Key: key })).catch(() => undefined);
            }
        } catch (e) {
            console.warn("[Stop] Could not check the stop marker:", e);
        }
        return stopped;
    };
}

// @ts-ignore - awslambda is provided by the AWS runtime
export const handler = awslambda.streamifyResponse(
    async (event: CallerEvent, responseStream: HttpResponseStream, _context: Context) => {
        // Clear per-invocation secret cache so each request fetches fresh keys
        // from AWS Secrets Manager (clients are still reused if key unchanged).
        resetInvocationCache();

        // Only signed-in users may chat. Verified from the Cognito ID token,
        // never from the request body.
        const caller = await getCaller(event.headers);
        if (!caller) {
            endWithError(responseStream, 401, "Unauthorized");
            return;
        }

        const body = event.isBase64Encoded
            ? JSON.parse(Buffer.from(event.body, "base64").toString("utf-8"))
            : typeof event.body === "string" ? JSON.parse(event.body) : event.body;

        // The browser sends requestId (older callers request_id); it names the
        // stop marker when the user presses Stop.
        const requestId = body?.requestId || body?.request_id || undefined;
        let userMessage: string = body?.message || "Hello";
        // Ask (default) answers step by step. Plan runs the full pipeline
        // (never the fast path) and then the planner, which builds a costed,
        // priority-ordered action plan shown beside the chat.
        // Edit changes the current plan from a chat instruction with one LLM
        // call and no retrieval (cheap), see editPlan.
        const mode: "ask" | "plan" | "edit" =
            body?.mode === "plan" ? "plan" : body?.mode === "edit" ? "edit" : "ask";
        // Stable across turns when the client sends it; fallback keeps the
        // write working for callers that don't. Resolved BEFORE history
        // fetch since fetchChatContext needs it as the query key.
        const chatSessionId = body?.chatSessionId || randomUUID();
        // Generated ONCE here, threaded through state, and reused for BOTH
        // aggregatorNode's S3 upload key and the final persistChatTurn
        // write below — see state.ts's chatTime field comment for why
        // these must be the exact same string, not independently computed
        // "now" timestamps at two different points in the request.
        const chatTime = new Date().toISOString();

        // History now comes from DynamoDB, not the frontend — the client
        // only needs to send chatSessionId. This is a deliberate trust
        // boundary: a client can no longer inject fabricated prior turns
        // into what the synthesizer treats as conversation context, since
        // this Lambda is the only thing that decides what "history" means
        // for a session. See fetchChatContext for the fetch/digest-cache
        // mechanics (last 15 real turns; oldest 10 condensed into one
        // cached digest, most recent 5 kept verbatim).
        //
        // NOT awaited here — started immediately so the fetch (and, on a
        // digest cache miss, an LLM summarization call) runs CONCURRENTLY
        // with the main workflow's preprocessor/orchestrator/workers/
        // aggregator stages, none of which need chat history at all. Only
        // synthesizerNode actually needs it, and it awaits this same
        // promise right before use (see runMultiAgentWorkflow's
        // chatHistoryPromise param) — so history is never silently
        // dropped, it's just no longer pure upfront latency before the
        // workflow even starts.
        //
        // Started only AFTER the ownership check below, so nothing (not even
        // a digest summarization) runs on a session the caller doesn't own.
        //
        // Separate, small, FAST query — the last 5 real turns, AWAITED
        // here (unlike chatHistoryPromise) because the classify+expand
        // pre-step needs this BEFORE deciding whether to run the retrieval
        // pipeline at all. It doubles as the ownership check: every real
        // turn of a session carries its owner's userId, so a session that
        // already has turns must belong to the caller. Rows without a userId
        // predate sign-in and belong to nobody, so they are refused too.
        const classifyLookbackRows = await fetchClassifyLookback(chatSessionId);
        if (classifyLookbackRows.some((r) => r.userId !== caller.userId)) {
            endWithError(responseStream, 403, "Forbidden");
            return;
        }
        // "retry" / "ลองใหม่" on its own: run the previous question again
        // (newest stored turn first). Not in Edit mode, where it is an
        // instruction about the plan.
        if (mode !== "edit" && isRetryPhrase(userMessage) && classifyLookbackRows[0]?.userInput) {
            console.log(`[Retry] "${userMessage}" -> re-running the previous question`);
            userMessage = classifyLookbackRows[0].userInput;
        }
        const chatHistoryPromise = fetchChatContext(chatSessionId);
        const shouldStop = stopChecker(chatSessionId, requestId);
        const stopPoint = async () => {
            if (await shouldStop()) throw new StopRequestedError();
        };

        const metadata = {
            statusCode: 200,
            headers: { "Content-Type": "application/x-ndjson" },
        };
        responseStream = awslambda.HttpResponseStream.from(responseStream, metadata);

        try {
            const pad = " ".repeat(1024);

            // Initialize workflow — debug only (exposes no sensitive data but
            // adds noise to the network tab in production).
            if (DEBUG_MODE) {
                responseStream.write(JSON.stringify({ 
                    type: "initializing", 
                    requestId: requestId, 
                    message: "Starting multi-agent KG reasoning workflow..." 
                }) + pad + "\n");
            }

            // Get configuration from environment
            const llmProvider = process.env.REASONING_PROVIDER || "openrouter";
            const orchestratorModel = process.env.ORCHESTRATOR_MODEL || "anthropic/claude-3.5-sonnet";
            const workerModel = process.env.WORKER_MODEL || "anthropic/claude-3.5-sonnet";
            const synthesizerModel = process.env.SYNTHESIZER_MODEL || "anthropic/claude-3.5-sonnet";

            // ready chunk exposes provider + model names — debug only.
            if (DEBUG_MODE) {
                responseStream.write(JSON.stringify({ 
                    type: "ready", 
                    requestId: requestId, 
                    message: "Configuration loaded",
                    config: {
                        provider: llmProvider,
                        orchestratorModel: orchestratorModel,
                        workerModel: workerModel,
                        synthesizerModel: synthesizerModel
                    }
                }) + pad + "\n");
            }

            // processing chunk echoes the raw user query — debug only.
            if (DEBUG_MODE) {
                responseStream.write(JSON.stringify({ 
                    type: "processing", 
                    requestId: requestId, 
                    message: "Running orchestrator → workers → synthesizer workflow",
                    query: userMessage
                }) + pad + "\n");
            }

            // The plan on the user's screen (maybe edited by hand) is the one
            // to revise. Fall back to the latest stored plan of the session.
            const currentPlan = (): CommunityPlan | null =>
                planFromClient(body?.plan) ??
                classifyLookbackRows
                    .map((r) => parseStoredPlan(r.planJson))
                    .find((p): p is CommunityPlan => !!p) ??
                null;

            if (mode === "edit") {
                await runPlanEdit({
                    responseStream,
                    requestId,
                    chatSessionId,
                    chatTime,
                    userId: caller.userId,
                    userMessage,
                    plan: currentPlan(),
                    chatHistoryPromise,
                    llmProvider,
                    llmModel: process.env.PLAN_EDITOR_MODEL || process.env.PLANNER_MODEL || synthesizerModel,
                    pad,
                    shouldStop,
                });
                return;
            }

            const previousTurns: PreviousTurnContext[] = classifyLookbackRows.map((r) => ({
                userInput: r.userInput || "",
                aiAnswer: r.aiAnswer || "",
                aggregatedS3Path: r.aggregatedS3Path,
            }));

            const finalState = await runMultiAgentWorkflow({
                userQuery: userMessage,
                requestId: requestId,
                chatSessionId: chatSessionId,
                chatTime: chatTime,
                chatHistoryPromise: chatHistoryPromise,
                previousTurns: previousTurns,
                llmProvider: llmProvider,
                llmModelOrchestrator: orchestratorModel,
                llmModelWorker: workerModel,
                llmModelSynthesizer: synthesizerModel,
                forceFullRoute: mode === "plan",
                shouldStop,
                streamCallback: async (event) => {
                    // Stream each node event to the client
                    responseStream.write(JSON.stringify({
                        type: event.type,
                        requestId: requestId,
                        node: event.node,
                        message: event.message,
                        details: event.details,
                    }) + pad + "\n");
                },
            });

            // workflow_complete exposes internal pipeline counts — debug only.
            if (DEBUG_MODE) {
                responseStream.write(JSON.stringify({ 
                    type: "workflow_complete", 
                    requestId: requestId,
                    message: "Workflow completed successfully",
                    summary: {
                        status: finalState.status,
                        strategiesExecuted: finalState.strategies.length,
                        entitiesFound: finalState.entitiesFound.length,
                        predicatesFound: finalState.predicatesFound.length,
                        communitiesIdentified: finalState.communitiesIdentified.length,
                        totalResults: finalState.totalResultsCount,
                        executionTime: finalState.executionTimeSeconds
                    }
                }) + pad + "\n");
            }

            // Send final answer.
            // Production payload: only what the UI actually needs.
            // Debug payload: adds raw UUID arrays, internal counts, and the
            // full workflow state for inspection in the network tab.
            const productionData = {
                answer: finalState.finalAnswer,
                synthesisQuality: finalState.synthesisQuality,
                // Clickable follow-ups (or a clarifying question's options).
                suggestions: finalState.suggestions || [],
                metadata: {
                    isFollowupQuery: finalState.isFollowupQuery,
                    skippedRetrieval: finalState.skippedRetrieval,
                    retrievalRoute: finalState.retrievalRoute,
                    // s.approach is only set on legacy ReAct-fallback strategies;
                    // new-architecture specs use s.tool instead (graph_hop/
                    // find_paths/community_explore).
                    strategies: finalState.strategies.map(s => ({ name: s.name, approach: s.tool ?? s.approach })),
                    executionTimeSeconds: finalState.executionTimeSeconds,
                },
            };
            const debugExtra = DEBUG_MODE ? {
                metadata: {
                    ...productionData.metadata,
                    entitiesFound: finalState.entitiesFound,
                    predicatesFound: finalState.predicatesFound,
                    communitiesIdentified: finalState.communitiesIdentified,
                    resolutionMethod: finalState.resolutionMethod,
                    communityResolution: finalState.preprocessor_community_resolution,
                    filesRead: finalState.filesRead,
                    resultsAnalyzed: finalState.resultsAnalyzed,
                    preprocessorChunkIds: finalState.preprocessor_chunk_ids,
                },
                fullState: finalState,
            } : {};
            responseStream.write(JSON.stringify({
                type: "response",
                requestId: requestId,
                // Echo the server-generated chatTime so the client can adopt it
                // as this message's stable id — it's the exact value used as the
                // DynamoDB range key and the aggregator's S3 key for this turn
                // (see persistChatTurn / aggregator-store.buildKey), so a later
                // load/delete can target the backend row directly.
                chatTime: chatTime,
                data: { ...productionData, ...debugExtra },
            }) + "\n");

            // Plan mode: build (or revise) the plan AFTER the answer is
            // streamed, so the user reads the answer while the plan is being
            // drafted. Skipped when the workflow only asked a clarifying
            // question: that is an Ask step, and the plan waits for the reply.
            let plan: CommunityPlan | null = null;
            if (mode === "plan" && finalState.synthesisQuality !== "clarification" && finalState.finalAnswer) {
                await stopPoint();
                responseStream.write(JSON.stringify({
                    type: "plan_start",
                    requestId: requestId,
                    chatTime: chatTime,
                }) + pad + "\n");

                // Revise the current plan of this session, if there is one.
                const previousPlan = currentPlan();

                plan = await generatePlan({
                    userQuery: userMessage,
                    answer: finalState.finalAnswer,
                    aggregatedFilepath: finalState.aggregatedFilepath,
                    chatHistory: await chatHistoryPromise,
                    previousPlan,
                    llmProvider,
                    llmModel: process.env.PLANNER_MODEL || synthesizerModel,
                });

                responseStream.write(JSON.stringify(
                    plan
                        ? { type: "plan", requestId: requestId, chatTime: chatTime, plan }
                        : { type: "plan_error", requestId: requestId, chatTime: chatTime }
                ) + "\n");
            }

            // Persist the turn to DynamoDB (best-effort). Done after the final
            // response so a DB issue never blocks the answer. Persisted even
            // when the workflow hit an error — the turn is still worth logging.
            //
            // NOTE: "evidence" now logs preprocessor_chunk_ids — the actual S3
            // evidence chunk references the preprocessor surfaced (community_id
            // + chunk_id pairs, see preprocessor.ts Step 9) — replacing the old
            // preprocessor_evidence_ids field (raw Qdrant evidence_registry
            // point IDs), which no longer exists in this architecture. This is
            // the closest equivalent: a literal reference to which source
            // material backed this turn's answer, not just extracted term names.
            // Stopped while the answer or plan was being written: not stored.
            await stopPoint();
            await persistChatTurn({
                chatSessionId,
                // Owner of the turn: partitions sessions per user (the
                // ChatHistory list reads the table's byUser index).
                userId: caller.userId,
                // finalState.chatTime is the SAME value generated upfront
                // (threaded through state) — falls back to the local
                // chatTime variable only if something cleared it
                // unexpectedly, never recomputed fresh here, since that
                // would break the match with aggregatorNode's S3 upload key.
                chatTime: finalState.chatTime || chatTime,
                userInput: userMessage,
                evidence: finalState.preprocessor_evidence_ids || [],
                filteredEntities: finalState.preprocessor_entity_details || {},
                filteredPredicates: finalState.preprocessor_predicate_details || {},
                aiAnswer: finalState.finalAnswer || "",
                mode,
                ...(plan ? { planJson: JSON.stringify(plan) } : {}),
                ...(finalState.suggestions?.length ? { suggestions: finalState.suggestions } : {}),
                // Present only when aggregatorNode actually ran and its S3
                // upload succeeded (see aggregator-store.ts) — absent on a
                // skipped-retrieval follow-up turn (nothing new was
                // aggregated, so there's nothing new to persist) or when
                // AGGREGATED_RESULTS_BUCKET isn't configured.
                ...(finalState.aggregatedS3Path ? { aggregatedS3Path: finalState.aggregatedS3Path } : {}),
            });

        } catch (error) {
            if (error instanceof StopRequestedError) {
                // The browser already let go of the stream; this is for the log.
                console.log(`[Stop] Request ${requestId} stopped by the user; turn not stored.`);
                responseStream.write(JSON.stringify({ type: "stopped", requestId }) + "\n");
                return;
            }
            responseStream.write(JSON.stringify({ 
                type: "error", 
                requestId: requestId, 
                message: String(error),
                // Stack traces expose internal file paths — debug only.
                ...(DEBUG_MODE && error instanceof Error ? { stack: error.stack } : {}),
            }) + "\n");
        } finally {
            responseStream.end(); // Only called ONCE at the very end
        }
    }
);