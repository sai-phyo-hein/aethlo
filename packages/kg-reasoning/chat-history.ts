import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, QueryCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";

// Read API for the ChatMessages log. Non-streaming (buffered Function URL),
// unlike the streaming ChatHandler. SST externalizes @aws-sdk/*, so the Lambda
// Node 20 runtime supplies these at runtime; the devDependency only provides
// types at build time. Own client — SST bundles each handler independently.
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface FunctionUrlEvent {
    body: string | null;
    isBase64Encoded?: boolean;
    requestContext?: { http?: { method?: string } };
}

export interface ChatTurnRow {
    chatSessionId: string;
    chatTime: string;
    userInput: string;
    aiAnswer: string;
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

function json(statusCode: number, payload: unknown) {
    return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(payload) };
}

/**
 * Scan the whole table, following pagination. O(table size) RCUs per call —
 * fine while the log is small; needs a session-indexed metadata view at scale.
 */
async function scanAll(tableName: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
        const res = await ddb.send(
            new ScanCommand({ TableName: tableName, ExclusiveStartKey: lastKey })
        );
        if (res.Items) items.push(...(res.Items as Record<string, unknown>[]));
        lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);
    return items;
}

/** Group raw rows into one summary per chatSessionId, newest session first. */
function groupSessions(rows: Record<string, unknown>[]): SessionMeta[] {
    const bySession = new Map<string, { chatTime: string; userInput: string }[]>();
    for (const row of rows) {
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

    try {
        const action = body.action;

        if (action === "list") {
            const rows = await scanAll(tableName);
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
            const turns: ChatTurnRow[] = (res.Items ?? []).map((it) => ({
                chatSessionId: String(it.chatSessionId ?? ""),
                chatTime: String(it.chatTime ?? ""),
                userInput: String(it.userInput ?? ""),
                aiAnswer: String(it.aiAnswer ?? ""),
            }));
            return json(200, { turns });
        }

        if (action === "delete") {
            const sid = body.chatSessionId;
            if (typeof sid !== "string" || !sid) {
                return json(400, { error: "chatSessionId required" });
            }
            // Query every turn in the session (hash = chatSessionId). The range
            // key (chatTime) is required for a DeleteRequest, so fetch it too.
            const queried = await ddb.send(
                new QueryCommand({
                    TableName: tableName,
                    KeyConditionExpression: "chatSessionId = :sid",
                    ProjectionExpression: "chatSessionId, chatTime",
                    ExpressionAttributeValues: { ":sid": sid },
                })
            );
            const items = (queried.Items ?? []) as {
                chatSessionId: string;
                chatTime: string;
            }[];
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
