import { ChatOpenAI } from "@langchain/openai";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { OpenAI } from "openai";

const secretsClient = new SecretsManagerClient({ region: "ap-southeast-1" });
let cachedSecrets: Record<string, string> = {};

// Module-level client caches — avoids re-creating HTTP connection pools per call.
const _embeddingClientCache: Record<string, OpenAI> = {};
const _reasoningLLMCache: Record<string, ChatOpenAI> = {};

export async function fetchSecret(secretName: string): Promise<string> {
    if (cachedSecrets[secretName]) {
        console.log(`[Secrets Manager] Using cached secret: ${secretName}`);
        return Promise.resolve(cachedSecrets[secretName]);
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
        cachedSecrets[secretName] = response.SecretString;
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
    // Check cache first — avoids re-creating HTTP connection pools per call.
    const cacheKey = `${llmProvider}:${llmModel}:${temperature}`;
    if (cacheKey in _reasoningLLMCache) {
        console.log("[Model Setup] ✓ Returning cached ChatOpenAI instance for", cacheKey);
        return _reasoningLLMCache[cacheKey];
    }

    console.log("[Model Setup] ── Configuration ──────────────────────────");
    console.log("[Model Setup] Provider:", llmProvider);
    console.log("[Model Setup] Model:", llmModel);
    console.log("[Model Setup] Temperature:", temperature);

    const apiKeyEnvVar: string = PROVIDER_API_KEY_ENV_VARS[llmProvider];
    if (!apiKeyEnvVar) {
        console.error("[Model Setup] ❌ Unsupported LLM provider:", llmProvider);
        throw new Error(`Unsupported LLM provider: ${llmProvider}`);
    }
    console.log("[Model Setup] API Key Secret Name:", apiKeyEnvVar);

    const baseUrl = PROVIDER_BASE_URLS[llmProvider];
    if (!baseUrl) {
        console.error("[Model Setup] ❌ Base URL not defined for provider:", llmProvider);
        throw new Error(`Base URL not defined for provider: ${llmProvider}`);
    }
    console.log("[Model Setup] Base URL:", baseUrl);

    console.log("[Model Setup] Fetching API key from AWS Secrets Manager...");
    const apiKey = await fetchSecret(apiKeyEnvVar);
    console.log("[Model Setup] ✓ API key retrieved successfully from Secrets Manager");
    console.log("[Model Setup] API key length:", apiKey.length, "characters");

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

    console.log("[Model Setup] Creating ChatOpenAI instance...");
    const llm = new ChatOpenAI(kwargs);
    console.log("[Model Setup] ✓ ChatOpenAI instance created successfully");

    // Add callbacks to log requests/responses for debugging
    llm.callbacks = [{
        handleLLMStart: async (_llm, prompts) => {
            console.log("[LLM Request] Making request to", baseUrl);
            console.log("[LLM Request] Model:", llmModel);
            console.log("[LLM Request] Prompt count:", prompts.length);
            if (prompts.length > 0) {
                const firstPrompt = JSON.stringify(prompts[0]).substring(0, 500);
                console.log("[LLM Request] First prompt preview:", firstPrompt);
            }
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
    console.log("[Model Setup] ────────────────────────────────────────────");

    return llm;
}


export async function getEmbeddingClient() {
    // Return a cached OpenAI-compatible client for the active Embedding provider.
    // Client is cached by provider so the HTTP connection pool is reused.
    const provider = process.env.EMBEDDING_PROVIDER || "openai";
    if (provider in _embeddingClientCache) {
        return _embeddingClientCache[provider];
    }

    const apiKeyEnvVar: string = PROVIDER_API_KEY_ENV_VARS[provider];
    if (!apiKeyEnvVar) {
        throw new Error(`Unsupported embedding provider: ${provider}`);
    }
    const baseUrl = PROVIDER_BASE_URLS[provider];
    if (!baseUrl) {
        throw new Error(`Base URL not defined for provider: ${provider}`);
    }
    const apiKey = await fetchSecret(apiKeyEnvVar);

    const kwargs: any = {
        apiKey,
        configuration: {
            baseURL: baseUrl
        }
    };

    const client = new OpenAI(kwargs);
    _embeddingClientCache[provider] = client;
    return client;
}
