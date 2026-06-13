import { Context } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";
import { runMultiAgentWorkflow } from "./workflows/multi-agent-workflow";
import { resetInvocationCache } from "./utils/model-setup";


interface CallerEvent {
    body: string;
    request_id: string;
    isBase64Encoded: boolean;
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
        console.log(`[ChatStore] Persisted chat turn (session ${item.chatSessionId})`);
    } catch (e) {
        console.error("[ChatStore] Failed to persist chat turn:", e);
    }
}

// @ts-ignore - awslambda is provided by the AWS runtime
export const handler = awslambda.streamifyResponse(
    async (event: CallerEvent, responseStream: HttpResponseStream, _context: Context) => {
        // Clear per-invocation secret cache so each request fetches fresh keys
        // from AWS Secrets Manager (clients are still reused if key unchanged).
        resetInvocationCache();

        const body = event.isBase64Encoded
            ? JSON.parse(Buffer.from(event.body, "base64").toString("utf-8"))
            : typeof event.body === "string" ? JSON.parse(event.body) : event.body;

        const requestId = body?.request_id || undefined;
        const userMessage = body?.message || "Hello";
        const chatHistory = Array.isArray(body?.history) ? body.history : [];
        // Stable across turns when the client sends it; fallback keeps the
        // write working for callers that don't.
        const chatSessionId = body?.chatSessionId || randomUUID();

        const metadata = {
            statusCode: 200,
            headers: { "Content-Type": "application/x-ndjson" },
        };
        responseStream = awslambda.HttpResponseStream.from(responseStream, metadata);

        try {
            const pad = " ".repeat(1024);

            // Initialize workflow
            responseStream.write(JSON.stringify({ 
                type: "initializing", 
                requestId: requestId, 
                message: "Starting multi-agent KG reasoning workflow..." 
            }) + pad + "\n");

            // Get configuration from environment
            const llmProvider = process.env.REASONING_PROVIDER || "openrouter";
            const orchestratorModel = process.env.ORCHESTRATOR_MODEL || "anthropic/claude-3.5-sonnet";
            const workerModel = process.env.WORKER_MODEL || "anthropic/claude-3.5-sonnet";
            const synthesizerModel = process.env.SYNTHESIZER_MODEL || "anthropic/claude-3.5-sonnet";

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

            // Execute the multi-agent workflow
            responseStream.write(JSON.stringify({ 
                type: "processing", 
                requestId: requestId, 
                message: "Running orchestrator → workers → synthesizer workflow",
                query: userMessage
            }) + pad + "\n");

            const finalState = await runMultiAgentWorkflow({
                userQuery: userMessage,
                requestId: requestId,
                chatHistory: chatHistory,
                llmProvider: llmProvider,
                llmModelOrchestrator: orchestratorModel,
                llmModelWorker: workerModel,
                llmModelSynthesizer: synthesizerModel,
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

            // Stream progress updates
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

            // Send final answer
            responseStream.write(JSON.stringify({ 
                type: "response", 
                requestId: requestId, 
                data: {
                    answer: finalState.finalAnswer,
                    synthesisQuality: finalState.synthesisQuality,
                    metadata: {
                        entitiesFound: finalState.entitiesFound,
                        predicatesFound: finalState.predicatesFound,
                        communitiesIdentified: finalState.communitiesIdentified,
                        strategies: finalState.strategies.map(s => ({ name: s.name, approach: s.approach })),
                        resolutionMethod: finalState.resolutionMethod,
                        filesRead: finalState.filesRead,
                        resultsAnalyzed: finalState.resultsAnalyzed,
                        executionTimeSeconds: finalState.executionTimeSeconds
                    },
                    fullState: finalState
                }
            }) + "\n");

            // Persist the turn to DynamoDB (best-effort). Done after the final
            // response so a DB issue never blocks the answer. Persisted even
            // when the workflow hit an error — the turn is still worth logging.
            await persistChatTurn({
                chatSessionId,
                chatTime: new Date().toISOString(),
                userInput: userMessage,
                evidence: finalState.preprocessor_evidence_ids || [],
                filteredEntities: finalState.preprocessor_entity_details || {},
                filteredPredicates: finalState.preprocessor_predicate_details || {},
                aiAnswer: finalState.finalAnswer || "",
            });

        } catch (error) {
            responseStream.write(JSON.stringify({ 
                type: "error", 
                requestId: requestId, 
                message: String(error),
                stack: error instanceof Error ? error.stack : undefined
            }) + "\n");
        } finally {
            responseStream.end(); // Only called ONCE at the very end
        }
    }
);