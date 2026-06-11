import { Context } from "aws-lambda";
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