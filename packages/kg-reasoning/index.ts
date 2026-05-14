import { Context } from "aws-lambda";
import { OrchestratorAgent } from "./agents/orchestrator";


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

            // Initialize orchestrator
            responseStream.write(JSON.stringify({ type: "initializing", request_id, message: "Setting up orchestrator..." }) + pad + "\n");
            
            const provider = process.env.REASONING_PROVIDER || "openrouter";
            const model = process.env.ORCHESTRATOR_MODEL || "anthropic/claude-3.5-sonnet";
            
            const orchestrator = new OrchestratorAgent(provider, model, 0.7);
            await orchestrator.initialize();

            responseStream.write(JSON.stringify({ type: "ready", request_id, message: "Orchestrator initialized" }) + pad + "\n");

            // Process the message with orchestrator
            responseStream.write(JSON.stringify({ type: "processing", request_id, message: `Processing: ${userMessage}` }) + pad + "\n");
            
            // Invoke the agent
            const result = await orchestrator.agent.invoke({ messages: [{ role: "user", content: userMessage }] });
            
            responseStream.write(JSON.stringify({ 
                type: "response", 
                request_id, 
                data: { 
                    message: result.messages[result.messages.length - 1].content,
                    full_result: result 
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