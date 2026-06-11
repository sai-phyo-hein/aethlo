import { ChatOpenAI } from "@langchain/openai";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { OpenAI } from "openai";

const secretsClient = new SecretsManagerClient({ region: "ap-southeast-1" });

// Per-invocation secret cache — cleared at the start of each Lambda invocation.
// Avoids stale keys when secrets are rotated while the container stays warm.
let _invocationSecrets: Record<string, string> = {};

// Module-level client caches keyed by `${provider}:${keyHash}:${model}`.
// The keyHash component ensures clients are recreated when secrets rotate.
const _embeddingClientCache: Record<string, OpenAI> = {};
const _reasoningLLMCache: Record<string, ChatOpenAI> = {};

/**
 * Clear per-invocation caches. Called once at the top of the Lambda handler.
 */
export function resetInvocationCache(): void {
    _invocationSecrets = {};
}

export async function fetchSecret(secretName: string): Promise<string> {
    if (_invocationSecrets[secretName]) {
        console.log(`[Secrets Manager] Using invocation-cached secret: ${secretName}`);
        return _invocationSecrets[secretName];
    }

    console.log(`[Secrets Manager] Fetching secret: /amplify/secrets/${secretName}`);
    const command = new GetSecretValueCommand({ SecretId: `/amplify/secrets/${secretName}` });

    try {
        const response = await secretsClient.send(command);

        if (!response.SecretString) {
            console.error(`[Secrets Manager] ❌ Secret ${secretName} has no string value`);
            throw new Error(`Secret ${secretName} has no string value`);
        }

        console.log(`[Secrets Manager] ✓ Secret retrieved successfully: ${secretName}`);
        _invocationSecrets[secretName] = response.SecretString;
        return response.SecretString;
    } catch (error) {
        console.error(`[Secrets Manager] ❌ Failed to fetch secret ${secretName}:`, error);
        throw error;
    }
}

const PROVIDER_API_KEY_ENV_VARS: Record<string, string> = {
    "openrouter": "OPENROUTER_API_KEY",
    "groq": "GROQ_API_KEY",
    "nvidia": "NVIDIA_API_KEY",
    "openai": "OPENAI_API_KEY",
}

const PROVIDER_BASE_URLS: Record<string, string> = {
    "openrouter": "https://openrouter.ai/api/v1",
    "groq": "https://api.groq.com/openai/v1",
    "nvidia": "https://integrate.api.nvidia.com/v1",
    "openai": "https://api.openai.com/v1",
}

export async function getReasoningLLM(llmProvider: string, llmModel: string, temperature: number = 0.1) {

    const apiKeyEnvVar: string = PROVIDER_API_KEY_ENV_VARS[llmProvider];
    if (!apiKeyEnvVar) {
        console.error("[Model Setup] ❌ Unsupported LLM provider:", llmProvider);
        throw new Error(`Unsupported LLM provider: ${llmProvider}`);
    }

    const baseUrl = PROVIDER_BASE_URLS[llmProvider];
    if (!baseUrl) {
        console.error("[Model Setup] ❌ Base URL not defined for provider:", llmProvider);
        throw new Error(`Base URL not defined for provider: ${llmProvider}`);
    }

    const apiKey = await fetchSecret(apiKeyEnvVar);

    // Include a key fingerprint in the cache key so clients are recreated
    // when the secret rotates between invocations.
    const keyHash = apiKey.slice(-6);
    const cacheKey = `${llmProvider}:${llmModel}:${temperature}:${keyHash}`;
    if (cacheKey in _reasoningLLMCache) {
        return _reasoningLLMCache[cacheKey];
    }

    const kwargs: any = {
        model: llmModel,
        temperature,
        apiKey,
        configuration: {
            baseURL: baseUrl
        },
        timeout: 60000, // 60 second timeout to prevent hanging
        maxRetries: 2, // Retry failed requests up to 2 times
    };

    const llm = new ChatOpenAI(kwargs);

    // Add callbacks to log requests/responses for debugging
    llm.callbacks = [{
        handleLLMStart: async (_llm, prompts) => {
            console.log("[LLM Request] Prompt count:", prompts.length);
        },
        handleLLMEnd: async (output) => {
            console.log("[LLM Response] ✓ Request completed successfully");
            console.log("[LLM Response] Generations:", output.generations.length);
        },
        handleLLMError: async (error) => {
            console.error("[LLM Error] Request failed:", error.message);
            console.error("[LLM Error] Status:", (error as any).status);
            console.error("[LLM Error] Code:", (error as any).code);
        }
    }];

    // Cache the instance
    _reasoningLLMCache[cacheKey] = llm;

    return llm;
}


export async function getEmbeddingClient() {
    // Return a cached OpenAI-compatible client for the active Embedding provider.
    // Client is cached by provider+keyHash so the connection pool is reused
    // within an invocation, but clients are recreated when secrets rotate.
    const provider = process.env.EMBEDDING_PROVIDER || process.env.REASONING_PROVIDER || "openai";

    const apiKeyEnvVar: string = PROVIDER_API_KEY_ENV_VARS[provider];
    if (!apiKeyEnvVar) {
        throw new Error(`Unsupported embedding provider: ${provider}`);
    }
    const baseUrl = PROVIDER_BASE_URLS[provider];
    if (!baseUrl) {
        throw new Error(`Base URL not defined for provider: ${provider}`);
    }
    const apiKey = await fetchSecret(apiKeyEnvVar);

    const keyHash = apiKey.slice(-6);
    const cacheKey = `${provider}:${keyHash}`;
    if (cacheKey in _embeddingClientCache) {
        return _embeddingClientCache[cacheKey];
    }

    const client = new OpenAI({
        apiKey,
        baseURL: baseUrl,
    });
    _embeddingClientCache[cacheKey] = client;
    return client;
}
