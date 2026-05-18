import { Context } from "aws-lambda";
import { runMultiAgentWorkflow } from "./workflows/multi-agent_workflow";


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
        const body = event.isBase64Encoded
            ? JSON.parse(Buffer.from(event.body, "base64").toString("utf-8"))
            : typeof event.body === "string" ? JSON.parse(event.body) : event.body;

        const request_id = body?.request_id || undefined;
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
                request_id, 
                message: "Starting multi-agent KG reasoning workflow..." 
            }) + pad + "\n");

            // Get configuration from environment
            const llm_provider = process.env.REASONING_PROVIDER || "openrouter";
            const orchestrator_model = process.env.ORCHESTRATOR_MODEL || "anthropic/claude-3.5-sonnet";
            const worker_model = process.env.WORKER_MODEL || "anthropic/claude-3.5-sonnet";
            const synthesizer_model = process.env.SYNTHESIZER_MODEL || "anthropic/claude-3.5-sonnet";

            responseStream.write(JSON.stringify({ 
                type: "ready", 
                request_id, 
                message: "Configuration loaded",
                config: {
                    provider: llm_provider,
                    orchestrator_model,
                    worker_model,
                    synthesizer_model
                }
            }) + pad + "\n");

            // Execute the multi-agent workflow
            responseStream.write(JSON.stringify({ 
                type: "processing", 
                request_id, 
                message: "Running orchestrator → workers → synthesizer workflow",
                query: userMessage
            }) + pad + "\n");

            const finalState = await runMultiAgentWorkflow({
                user_query: userMessage,
                llm_provider,
                llm_model_orchestrator: orchestrator_model,
                llm_model_worker: worker_model,
                llm_model_synthesizer: synthesizer_model,
                streamCallback: async (event) => {
                    // Stream each node event to the client
                    responseStream.write(JSON.stringify({
                        type: event.type,
                        request_id,
                        node: event.node,
                        message: event.message,
                        details: event.details,
                    }) + pad + "\n");
                },
            });

            // Stream progress updates
            responseStream.write(JSON.stringify({ 
                type: "workflow_complete", 
                request_id,
                message: "Workflow completed successfully",
                summary: {
                    status: finalState.status,
                    strategies_executed: finalState.strategies.length,
                    entities_found: finalState.entities_found.length,
                    predicates_found: finalState.predicates_found.length,
                    communities_identified: finalState.communities_identified.length,
                    total_results: finalState.total_results_count,
                    execution_time: finalState.execution_time_seconds
                }
            }) + pad + "\n");

            // Send final answer
            responseStream.write(JSON.stringify({ 
                type: "response", 
                request_id, 
                data: {
                    answer: finalState.final_answer,
                    synthesis_quality: finalState.synthesis_quality,
                    metadata: {
                        entities_found: finalState.entities_found,
                        predicates_found: finalState.predicates_found,
                        communities_identified: finalState.communities_identified,
                        strategies: finalState.strategies.map(s => ({ name: s.name, approach: s.approach })),
                        resolution_method: finalState.resolution_method,
                        files_read: finalState.files_read,
                        results_analyzed: finalState.results_analyzed,
                        execution_time_seconds: finalState.execution_time_seconds
                    },
                    full_state: finalState
                }
            }) + "\n");

        } catch (error) {
            responseStream.write(JSON.stringify({ 
                type: "error", 
                request_id, 
                message: String(error),
                stack: error instanceof Error ? error.stack : undefined
            }) + "\n");
        } finally {
            responseStream.end(); // Only called ONCE at the very end
        }
    }
);