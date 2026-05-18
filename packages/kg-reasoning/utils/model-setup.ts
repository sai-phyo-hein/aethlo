import { ChatOpenAI } from "@langchain/openai";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { OpenAI } from "openai";

const secretsClient = new SecretsManagerClient({ region: "ap-southeast-1" });
let cachedSecrets: Record<string, string> = {};

export async function fetchSecret(secretName: string): Promise<string> {
    if (cachedSecrets[secretName]) return Promise.resolve(cachedSecrets[secretName]);

    const command = new GetSecretValueCommand({ SecretId: `/amplify/secrets/${secretName}` });
    const response = await secretsClient.send(command);

    if (!response.SecretString) {
        throw new Error(`Secret ${secretName} has no string value`);
    }

    cachedSecrets[secretName] = response.SecretString;
    return response.SecretString;
}

const _PROVIDER_API_KEY_ENV_VARS: Record<string, string> = {
    "openrouter": "OPENROUTER_API_KEY",
    "groq": "GROQ_API_KEY",
    "nvidia": "NVIDIA_API_KEY",
    "openai": "OPENAI_API_KEY",
}

const _PROVIDER_BASE_URLS: Record<string, string> = {
    "openrouter": "https://openrouter.ai/api/v1",
    "groq": "https://api.groq.com/openai/v1",
    "nvidia": "https://integrate.api.nvidia.com/v1",
    "openai": "https://api.openai.com/v1",
}

export async function getReasoningLLM(llmProvider: string, llm_model: string, temperature: number = 0.1) {
    const apiKeyEnvVar: string = _PROVIDER_API_KEY_ENV_VARS[llmProvider];
    if (!apiKeyEnvVar) {
        throw new Error(`Unsupported LLM provider: ${llmProvider}`);
    }
    const baseUrl = _PROVIDER_BASE_URLS[llmProvider];
    if (!baseUrl) {
        throw new Error(`Base URL not defined for provider: ${llmProvider}`);
    }
    const apiKey = await fetchSecret(apiKeyEnvVar);

    const kwargs: any = {
        model: llm_model,
        temperature,
        apiKey,
        configuration: {
            baseURL: baseUrl
        }
    };

    return new ChatOpenAI(kwargs);
}


export async function getEmbeddingClient() {
    // Return an OpenAI-compatible client configure for the active Embedding provider
    const provider = process.env.EMBEDDING_PROVIDER || "openai";
    const apiKeyEnvVar: string = _PROVIDER_API_KEY_ENV_VARS[provider];
    if (!apiKeyEnvVar) {
        throw new Error(`Unsupported embedding provider: ${provider}`);
    }
    const baseUrl = _PROVIDER_BASE_URLS[provider];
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

    // For now we return a ChatOpenAI client since it can handle both chat and embedding requests with the right configuration
    return new OpenAI(kwargs);
}
