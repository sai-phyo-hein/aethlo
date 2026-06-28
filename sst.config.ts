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
        ORCHESTRATOR_MODEL: "openai/gpt-4.1-mini",
        WORKER_MODEL: "openai/gpt-4.1-mini",
        SYNTHESIZER_MODEL: "openai/gpt-4.1-mini",
        OPENAI_EMBEDDING_MODEL: "openai/text-embedding-3-small",
        EVIDENCE_EMBEDDING_MODEL: "openai/text-embedding-3-large",
        SOURCE_DOC_BUCKET: "cmu-ci-documents",
        AGGREGATED_RESULTS_BUCKET : "ci-aggregated-results",
        CHAT_TABLE_NAME: chatTable.name,
        DEBUG_MODE: "false"
      },
      permissions: [
        {
          actions: ["secretsmanager:GetSecretValue"],
          resources: ["arn:aws:secretsmanager:ap-southeast-1:668889064034:secret:/amplify/secrets/*"],
        },
        // SOURCE_DOC_BUCKET (cmu-ci-documents) and AGGREGATED_RESULTS_BUCKET
        // (ci-aggregated-results) above are referenced as plain string
        // literals, not sst.aws.Bucket resources — they're pre-existing
        // buckets managed outside this stack, so SST's link:[] auto-grant
        // doesn't apply to them the way it does for chatTable. Each needs
        // its own explicit permissions entry, same as the Secrets Manager
        // grant above, or every S3 call against them fails with
        // AccessDenied regardless of how correct the application code is.
        //
        // cmu-ci-documents: read-only — chunk-tools.ts only ever calls
        // GetObject (fetching source document chunk text), never writes here.
        {
          actions: ["s3:GetObject"],
          resources: ["arn:aws:s3:::cmu-ci-documents/*"],
        },
        // ci-aggregated-results: read AND write — aggregator-store.ts
        // both uploads each turn's aggregated file (PutObject) and fetches
        // a PREVIOUS turn's file back on a follow-up skip-retrieval turn
        // (GetObject). Confirmed against aggregator-store.ts directly:
        // those are the only two S3 commands it issues against this
        // bucket, so no broader grant (e.g. ListBucket) is included.
        {
          actions: ["s3:GetObject", "s3:PutObject"],
          resources: ["arn:aws:s3:::ci-aggregated-results/*"],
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
        // Same bucket ChatHandler uploads each turn's aggregated markdown to;
        // the `evidence` action GETs {chatSessionId}/{chatTime}.md from here.
        AGGREGATED_RESULTS_BUCKET: "ci-aggregated-results",
      },
      permissions: [
        // Read-only on the aggregated-results bucket — the `evidence` action
        // only ever GetObjects (writes are ChatHandler's job, see its own grant
        // above). Same explicit-resource style as the other S3 grants here.
        {
          actions: ["s3:GetObject"],
          resources: ["arn:aws:s3:::ci-aggregated-results/*"],
        },
      ],
    });

    return {
      api: chatFunction.url,
      chatHistory: chatHistoryFunction.url,
    };
  },
});