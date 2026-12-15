import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, BatchWriteCommand, UpdateCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getCaller } from "./auth";
import { planFromClient } from "./agents/plan-schema";
import { isSentinelChatTime, stopMarkerChatTime } from "./workflows/stop";

// Read API for the ChatMessages log. Non-streaming (buffered Function URL),
// unlike the streaming ChatHandler. SST externalizes @aws-sdk/*, so the Lambda
// Node 20 runtime supplies these at runtime; the devDependency only provides
// types at build time. Own client — SST bundles each handler independently.
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// S3 client for the `evidence` action below — fetching one turn's
// aggregated-retrieval markdown from AGGREGATED_RESULTS_BUCKET. Same
// independent-client convention as `ddb` above.
const s3 = new S3Client(process.env.AWS_REGION ? { region: process.env.AWS_REGION } : {});

// Sentinel chatTime value for the cached older-turns digest row (see
// index.ts's fetchChatContext). "0000_digest" sorts before any real ISO
// timestamp chatTime, so a ScanIndexForward query would put it first if
// not filtered — it is a special row, not a real turn, and must never be
// surfaced by list/load as if it were one. Written by index.ts; read here
// only to recognize and exclude it.
const DIGEST_CHAT_TIME = "0000_digest";

/** The digest row and stop markers ("0000_..."): bookkeeping, never turns. */
function isDigestRow(row: { chatTime?: unknown }): boolean {
    return isSentinelChatTime(row.chatTime);
}

interface FunctionUrlEvent {
    body: string | null;
    headers?: Record<string, string | undefined>;
    isBase64Encoded?: boolean;
    requestContext?: { http?: { method?: string } };
}

export interface ChatTurnRow {
    chatSessionId: string;
    chatTime: string;
    userInput: string;
    aiAnswer: string;
    // S3 key for this turn's aggregated retrieval results (see
    // aggregator-store.ts) — null/absent for turns that skipped
    // retrieval entirely (a follow-up that reused a PRIOR turn's
    // content) or predate this feature. Surfaced here so a frontend
    // (or a later turn's classify step) can see what's actually
    // available to reference.
    aggregatedS3Path?: string;
    // "ask" | "plan"; absent on turns from before chat modes existed.
    mode?: string;
    // The plan built on a Plan-mode turn (see agents/planner.ts), parsed.
    plan?: unknown;
    // Clickable follow-up questions shown under the answer.
    suggestions?: string[];
}

export interface SessionMeta {
    id: string;
    title: string;
    timestamp: string;
    turnCount: number;
}

const CORS_HEADERS = {
    "Content-Type": "application/json",
    // Do NOT add Access-Control-Allow-Origin here. The Function URL layer
    // (url: true) already emits it on every response (plus Allow-Headers and
    // Allow-Methods). Setting it in the handler too makes the header appear
    // twice ("*, *") on the actual response and browsers reject the whole
    // response. Verified live: OPTIONS is clean (the layer short-circuits it),
    // but POST carried two access-control-allow-origin:* lines before this fix.
};

/** A Plan-mode turn's stored plan (JSON string), parsed; undefined if none. */
function parsePlanJson(v: unknown): unknown {
    if (typeof v !== "string" || !v) return undefined;
    try {
        return JSON.parse(v);
    } catch {
        return undefined;
    }
}

function json(statusCode: number, payload: unknown) {
    return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(payload) };
}

// GSI on the ChatMessages table: hash userId, range chatTime (sst.config.ts).
// Sparse: only real turn rows carry userId, so the digest row never shows up.
const USER_INDEX = process.env.CHAT_USER_INDEX || "byUser";

/**
 * All of one user's turn rows, via the byUser index, following pagination.
 * Replaces the old whole-table Scan: cost now grows with this user's history
 * only, and other users' sessions are never read.
 */
async function queryUserRows(tableName: string, userId: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
        const res = await ddb.send(
            new QueryCommand({
                TableName: tableName,
                IndexName: USER_INDEX,
                KeyConditionExpression: "userId = :uid",
                ExpressionAttributeValues: { ":uid": userId },
                ProjectionExpression: "chatSessionId, chatTime, userInput",
                ExclusiveStartKey: lastKey,
            })
        );
        if (res.Items) items.push(...(res.Items as Record<string, unknown>[]));
        lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);
    return items;
}

/** Keys (and owner) of every row of one session, digest row included. */
async function querySessionKeys(
    tableName: string,
    sid: string
): Promise<{ chatSessionId: string; chatTime: string; userId?: string }[]> {
    const items: { chatSessionId: string; chatTime: string; userId?: string }[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
        const res = await ddb.send(
            new QueryCommand({
                TableName: tableName,
                KeyConditionExpression: "chatSessionId = :sid",
                ProjectionExpression: "chatSessionId, chatTime, userId",
                ExpressionAttributeValues: { ":sid": sid },
                ExclusiveStartKey: lastKey,
            })
        );
        items.push(...((res.Items ?? []) as typeof items));
        lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);
    return items;
}

/**
 * True when every real turn of the session belongs to userId. A session with
 * no real turns counts as not owned. Rows without a userId predate sign-in and
 * belong to nobody. Callers answer "not owned" exactly like "not found", so
 * nobody can learn that someone else's session id exists.
 */
function ownedBy(rows: { chatTime?: unknown; userId?: unknown }[], userId: string): boolean {
    const real = rows.filter((r) => !isDigestRow(r));
    return real.length > 0 && real.every((r) => r.userId === userId);
}

/** Group raw rows into one summary per chatSessionId, newest session first. */
function groupSessions(rows: Record<string, unknown>[]): SessionMeta[] {
    const bySession = new Map<string, { chatTime: string; userInput: string }[]>();
    for (const row of rows) {
        if (isDigestRow(row)) continue; // never a real turn — exclude from counts/titles
        const id = String(row.chatSessionId ?? "");
        if (!id) continue;
        const turns = bySession.get(id) ?? [];
        turns.push({
            chatTime: String(row.chatTime ?? ""),
            userInput: String(row.userInput ?? ""),
        });
        bySession.set(id, turns);
    }

    const sessions: SessionMeta[] = [];
    for (const [id, turns] of bySession) {
        turns.sort((a, b) => a.chatTime.localeCompare(b.chatTime));
        const title = (turns[0]?.userInput || "(empty)").slice(0, 60);
        const timestamp = turns[turns.length - 1]?.chatTime ?? "";
        sessions.push({ id, title, timestamp, turnCount: turns.length });
    }
    sessions.sort((a, b) => b.timestamp.localeCompare(a.timestamp)); // newest first
    return sessions;
}

export const handler = async (event: FunctionUrlEvent) => {
    const tableName = process.env.CHAT_TABLE_NAME;
    if (!tableName) return json(500, { error: "CHAT_TABLE_NAME not set" });

    // OPTIONS preflight (also handled by the Function URL's CORS config).
    if (event.requestContext?.http?.method === "OPTIONS") {
        return json(200, { ok: true });
    }

    let body: Record<string, unknown> = {};
    try {
        const parsed = event.body ? JSON.parse(event.body) : {};
        body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
        return json(400, { error: "Invalid JSON body" });
    }

    // Every action is per user: verified from the Cognito ID token.
    const caller = await getCaller(event.headers);
    if (!caller) return json(401, { error: "Unauthorized" });

    try {
        const action = body.action;

        if (action === "list") {
            const rows = await queryUserRows(tableName, caller.userId);
            return json(200, { sessions: groupSessions(rows) });
        }

        if (action === "load") {
            const sid = body.chatSessionId;
            if (typeof sid !== "string" || !sid) {
                return json(400, { error: "chatSessionId required" });
            }
            const res = await ddb.send(
                new QueryCommand({
                    TableName: tableName,
                    KeyConditionExpression: "chatSessionId = :sid",
                    ExpressionAttributeValues: { ":sid": sid },
                    ScanIndexForward: true, // oldest turn first
                })
            );
            // A brand-new session (no turns yet) loads as empty; someone
            // else's session also loads as empty, revealing nothing.
            if (!ownedBy(res.Items ?? [], caller.userId)) return json(200, { turns: [] });
            const turns: ChatTurnRow[] = (res.Items ?? [])
                .filter((it) => !isDigestRow(it))
                .map((it) => ({
                    chatSessionId: String(it.chatSessionId ?? ""),
                    chatTime: String(it.chatTime ?? ""),
                    userInput: String(it.userInput ?? ""),
                    aiAnswer: String(it.aiAnswer ?? ""),
                    aggregatedS3Path: it.aggregatedS3Path ? String(it.aggregatedS3Path) : undefined,
                    mode: it.mode ? String(it.mode) : undefined,
                    plan: parsePlanJson(it.planJson),
                    suggestions: Array.isArray(it.suggestions) ? it.suggestions.map(String).slice(0, 4) : undefined,
                }));
            return json(200, { turns });
        }

        if (action === "evidence") {
            // Fetch one turn's aggregated-retrieval markdown from S3. The file
            // was uploaded by the ChatHandler's aggregator at
            // {AGGREGATED_RESULTS_BUCKET}/{chatSessionId}/{chatTime}.md (see
            // aggregator-store.ts buildKey). chatTime here is the SAME value
            // used as the DynamoDB range key for the turn — the frontend passes
            // it through as the assistant message's id (chat-section's response
            // handler + turnsToMessages both set id = chatTime).
            const sid = body.chatSessionId;
            const ct = body.chatTime;
            if (typeof sid !== "string" || typeof ct !== "string" || !sid || !ct) {
                return json(400, { error: "chatSessionId and chatTime required" });
            }
            const bucket = process.env.AGGREGATED_RESULTS_BUCKET;
            if (!bucket) return json(500, { error: "AGGREGATED_RESULTS_BUCKET not set" });
            const key = `${sid}/${ct}.md`;
            if (!ownedBy(await querySessionKeys(tableName, sid), caller.userId)) {
                return json(404, { error: "Evidence not found", key });
            }
            try {
                const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
                const b = obj.Body as any;
                let content: string;
                if (typeof b?.transformToString === "function") {
                    content = await b.transformToString("utf-8");
                } else {
                    // Fallback: manual stream collection (Node Readable).
                    const chunks: Buffer[] = [];
                    for await (const chunk of b) {
                        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    }
                    content = Buffer.concat(chunks).toString("utf-8");
                }
                return json(200, { content });
            } catch {
                // NoSuchKey (turn skipped retrieval, or predates this feature)
                // or a transient S3 error — either way there's no evidence to
                // show for this turn.
                return json(404, { error: "Evidence not found", key });
            }
        }

        if (action === "stop") {
            // The user pressed Stop: leave a marker that the ChatHandler
            // checks between steps, so the run halts after the step in
            // progress (see workflows/stop.ts). A first message's session has
            // no rows yet, so a session with no turns is fine too.
            const sid = body.chatSessionId;
            const rid = body.requestId;
            if (typeof sid !== "string" || typeof rid !== "string" || !sid || !rid || rid.length > 200) {
                return json(400, { error: "chatSessionId and requestId required" });
            }
            const rows = await querySessionKeys(tableName, sid);
            if (rows.some((r) => !isDigestRow(r)) && !ownedBy(rows, caller.userId)) {
                return json(404, { error: "Session not found" });
            }
            await ddb.send(
                new PutCommand({
                    TableName: tableName,
                    Item: {
                        chatSessionId: sid,
                        chatTime: stopMarkerChatTime(rid),
                        // For a TTL on the table, if one is set up; the
                        // ChatHandler deletes the marker once it sees it.
                        expiresAt: Math.floor(Date.now() / 1000) + 3600,
                    },
                })
            );
            return json(200, { ok: true });
        }

        if (action === "savePlan") {
            // The user edited the plan by hand in the plan panel: store it on
            // the turn that holds the session's current plan, so it comes
            // back when the session is reopened and the next Plan or Edit
            // turn revises this version.
            const sid = body.chatSessionId;
            const ct = body.chatTime;
            if (typeof sid !== "string" || typeof ct !== "string" || !sid || !ct || isSentinelChatTime(ct)) {
                return json(400, { error: "chatSessionId and chatTime required" });
            }
            const plan = planFromClient(body.plan);
            if (!plan) return json(400, { error: "A plan with at least one titled action is required" });
            try {
                await ddb.send(
                    new UpdateCommand({
                        TableName: tableName,
                        Key: { chatSessionId: sid, chatTime: ct },
                        UpdateExpression: "SET planJson = :p",
                        // Only an existing turn of the caller's own.
                        ConditionExpression: "attribute_exists(chatTime) AND userId = :uid",
                        ExpressionAttributeValues: { ":p": JSON.stringify(plan), ":uid": caller.userId },
                    })
                );
            } catch (e) {
                if ((e as { name?: string })?.name === "ConditionalCheckFailedException") {
                    return json(404, { error: "Turn not found" });
                }
                throw e;
            }
            return json(200, { plan });
        }

        if (action === "delete") {
            const sid = body.chatSessionId;
            if (typeof sid !== "string" || !sid) {
                return json(400, { error: "chatSessionId required" });
            }
            // Query every row in the session (hash = chatSessionId), digest
            // row included. The range key (chatTime) is required for a
            // DeleteRequest, and userId for the ownership check.
            const items = await querySessionKeys(tableName, sid);
            if (!ownedBy(items, caller.userId)) return json(200, { deleted: 0 });
            // BatchWriteCommand takes at most 25 request items per call.
            for (let i = 0; i < items.length; i += 25) {
                const batch = items.slice(i, i + 25);
                await ddb.send(
                    new BatchWriteCommand({
                        RequestItems: {
                            [tableName]: batch.map((it) => ({
                                DeleteRequest: {
                                    Key: {
                                        chatSessionId: it.chatSessionId,
                                        chatTime: it.chatTime,
                                    },
                                },
                            })),
                        },
                    })
                );
            }
            return json(200, { deleted: items.length });
        }

        return json(400, { error: `Unknown action: ${String(action)}` });
    } catch (e) {
        return json(500, { error: String(e) });
    }
};