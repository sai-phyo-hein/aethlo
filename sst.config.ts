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

    // Chat-turn log: one item per turn, grouped by session id, ordered by time.
    const chatTable = new sst.aws.Dynamo("ChatMessages", {
      fields: {
        chatSessionId: "string",
        chatTime: "string",
      },
      primaryIndex: { hashKey: "chatSessionId", rangeKey: "chatTime" },
    });

    const chatFunction = new sst.aws.Function("ChatHandler", {
      handler: "packages/kg-reasoning/index.handler",
      streaming: true,
      url: true,
      timeout: "3 minutes",
      // Grants the function DynamoDB access to chatTable and links its name.
      link: [chatTable],
      environment: {
        REASONING_PROVIDER: "openrouter",
        EMBEDDING_PROVIDER: "openrouter",
        ORCHESTRATOR_MODEL: "anthropic/claude-haiku-4.5",
        WORKER_MODEL: "anthropic/claude-haiku-4.5",
        SYNTHESIZER_MODEL: "anthropic/claude-haiku-4.5",
        OPENAI_EMBEDDING_MODEL: "openai/text-embedding-3-small",
        EVIDENCE_EMBEDDING_MODEL: "openai/text-embedding-3-large",
        CHAT_TABLE_NAME: chatTable.name,
      },
      permissions: [
        {
          actions: ["secretsmanager:GetSecretValue"],
          resources: ["arn:aws:secretsmanager:ap-southeast-1:668889064034:secret:/amplify/secrets/*"],
        },
      ],
    });

    // Read API for the ChatMessages log: lists sessions (Scan + group) and
    // loads a session's turns (Query). Non-streaming, unlike ChatHandler.
    // link:[chatTable] grants dynamodb:* on the table ARN (covers Scan/Query).
    const chatHistoryFunction = new sst.aws.Function("ChatHistory", {
      handler: "packages/kg-reasoning/chat-history.handler",
      url: true,
      timeout: "15 seconds",
      link: [chatTable],
      environment: {
        CHAT_TABLE_NAME: chatTable.name,
      },
    });

    return {
      api: chatFunction.url,
      chatHistory: chatHistoryFunction.url,
    };
  },
});