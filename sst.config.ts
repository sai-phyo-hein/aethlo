// sst.config.ts
/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  app(input) {
    return {
      name: "cmu-community-intelligence",
      removal: input?.stage === "production" ? "retain" : "remove",
      home: "aws",
    };
  },
  async run() {
    // Check if the secret ARN exists

    const chatFunction = new sst.aws.Function("ChatHandler", {
      handler: "packages/kg-reasoning/index.handler",
      streaming: true,
      url: true,
      timeout: "3 minutes",
      environment: {
        REASONING_PROVIDER: "openrouter",
        EMBEDDING_PROVIDER: "openrouter",
        ORCHESTRATOR_MODEL: "anthropic/claude-haiku-4.5",
        WORKER_MODEL: "anthropic/claude-haiku-4.5",
        SYNTHESIZER_MODEL: "anthropic/claude-haiku-4.5",
        OPENAI_EMBEDDING_MODEL: "openai/text-embedding-3-small",
        EVIDENCE_EMBEDDING_MODEL: "openai/text-embedding-3-large",
      },
      permissions: [
        {
          actions: ["secretsmanager:GetSecretValue"],
          resources: ["arn:aws:secretsmanager:ap-southeast-1:668889064034:secret:/amplify/secrets/*"],
        },
      ],
    });

    return {
      api: chatFunction.url,
    };
  },
});