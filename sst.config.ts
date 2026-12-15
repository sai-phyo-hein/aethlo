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

    // Sign-in: the Cognito user pool and web app client the sign-in page uses
    // (created from the CLI, see manual.md). Every function below verifies the
    // caller's ID token against these. Export both before deploying:
    //   COGNITO_USER_POOL_ID=ap-southeast-1_xxx COGNITO_CLIENT_ID=xxx npx sst deploy
    const userPoolId = process.env.COGNITO_USER_POOL_ID;
    const userPoolClientId = process.env.COGNITO_CLIENT_ID;
    if (!userPoolId || !userPoolClientId) {
      throw new Error("Set COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID before deploying (see manual.md).");
    }
    const authEnv = { COGNITO_USER_POOL_ID: userPoolId, COGNITO_CLIENT_ID: userPoolClientId };
    // The pool's region is the prefix of its id ("ap-southeast-1_AbC123").
    const userPoolArn = `arn:aws:cognito-idp:${userPoolId.split("_")[0]}:*:userpool/${userPoolId}`;

    // The web app now sends `Authorization: Bearer <idToken>`. A wildcard
    // Allow-Headers does not cover Authorization in browsers, so name it.
    const url = {
      cors: {
        allowOrigins: ["*"],
        allowMethods: ["POST" as const],
        allowHeaders: ["content-type", "authorization"],
      },
    };

    // Chat-turn log: one item per turn, grouped by session id, ordered by time.
    // Each turn row also carries userId (the owner's Cognito sub). The byUser
    // index lists one user's sessions without scanning everyone's. It is
    // sparse: rows without userId (the digest row, turns from before sign-in)
    // are not in it.
    const chatTable = new sst.aws.Dynamo("ChatMessages", {
      fields: {
        chatSessionId: "string",
        chatTime: "string",
        userId: "string",
      },
      primaryIndex: { hashKey: "chatSessionId", rangeKey: "chatTime" },
      globalIndexes: {
        byUser: { hashKey: "userId", rangeKey: "chatTime" },
      },
    });

    const chatFunction = new sst.aws.Function("ChatHandler", {
      handler: "packages/kg-reasoning/index.handler",
      streaming: true,
      url,
      // Plan mode adds a planner step after the full pipeline; the lead
      // agent may queue a worker for every village.
      timeout: "10 minutes",
      // Grants the function DynamoDB access to chatTable and links its name.
      link: [chatTable],
      environment: {
        REASONING_PROVIDER: "openrouter",
        EMBEDDING_PROVIDER: "openrouter",
        ORCHESTRATOR_MODEL: "openai/gpt-6-luna",
        WORKER_MODEL: "openai/gpt-6-luna",
        SYNTHESIZER_MODEL: "openai/gpt-6-luna",
        // "lead": one lead agent plans each answer and spawns village
        // workers (packages/kg-reasoning/workflows/lead-agent.ts).
        // "pipeline": the fixed fast/full/registry routing.
        AGENT_MODE: "lead",
        LEAD_MODEL: "openai/gpt-6-luna",
        LEAD_WORKER_MODEL: "openai/gpt-6-luna",
        // Builds the action plan in Plan mode (packages/kg-reasoning/agents/planner.ts).
        PLANNER_MODEL: "openai/gpt-6-luna",
        OPENAI_EMBEDDING_MODEL: "openai/text-embedding-3-small",
        EVIDENCE_EMBEDDING_MODEL: "openai/text-embedding-3-large",
        SOURCE_DOC_BUCKET: "cmu-ci-documents",
        AGGREGATED_RESULTS_BUCKET : "ci-aggregated-results",
        CHAT_TABLE_NAME: chatTable.name,
        DEBUG_MODE: "false",
        ...authEnv,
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
      url,
      timeout: "15 seconds",
      link: [chatTable],
      environment: {
        CHAT_TABLE_NAME: chatTable.name,
        // Same bucket ChatHandler uploads each turn's aggregated markdown to;
        // the `evidence` action GETs {chatSessionId}/{chatTime}.md from here.
        AGGREGATED_RESULTS_BUCKET: "ci-aggregated-results",
        CHAT_USER_INDEX: "byUser",
        ...authEnv,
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

    // Admin-only API behind the "Manage Users" menu: lists, adds, removes,
    // enables/disables the users allowed to sign in and sets their role. Checks the caller is in the `admins`
    // group itself (see user-admin.ts).
    const userAdminFunction = new sst.aws.Function("UserAdmin", {
      handler: "packages/kg-reasoning/user-admin.handler",
      url,
      timeout: "15 seconds",
      environment: { ...authEnv },
      permissions: [
        {
          actions: [
            "cognito-idp:ListUsers",
            "cognito-idp:ListUsersInGroup",
            "cognito-idp:AdminCreateUser",
            "cognito-idp:AdminDeleteUser",
            "cognito-idp:AdminAddUserToGroup",
            "cognito-idp:AdminRemoveUserFromGroup",
            "cognito-idp:AdminEnableUser",
            "cognito-idp:AdminDisableUser",
            "cognito-idp:AdminUserGlobalSignOut",
            // reads the pool's From address so its SES identity is never removed
            "cognito-idp:DescribeUserPool",
          ],
          resources: [userPoolArn],
        },
        // SES sandbox: adding a user creates their SES email identity (SES
        // emails them a verification link), removing one deletes it, and the
        // list shows each user's verification status
        // (packages/kg-reasoning/ses-identities.ts).
        {
          actions: ["ses:CreateEmailIdentity", "ses:DeleteEmailIdentity"],
          resources: [`arn:aws:ses:${userPoolId.split("_")[0]}:*:identity/*`],
        },
        {
          actions: ["ses:ListEmailIdentities", "ses:GetAccount"],
          resources: ["*"],
        },
      ],
    });

    // Intro videos for the sign-in page. Public read, because they play
    // before anyone signs in, so keep nothing but the videos in it. Upload
    // intro/aethlo-intro-en.mp4 and intro/aethlo-intro-th.mp4 after deploying
    // (docs/quickstart.md, "Intro videos") and give the web app
    // introVideoBaseUrl as VITE_INTRO_VIDEO_BASE_URL. S3 answers Range
    // requests itself, so the player can stream and seek.
    const introVideos = new sst.aws.Bucket("IntroVideos", {
      access: "public",
      cors: {
        allowOrigins: ["https://www.aethlo.site", "https://aethlo.site", "http://localhost:5173"],
        allowMethods: ["GET", "HEAD"],
        allowHeaders: ["Range"],
        exposeHeaders: ["Accept-Ranges", "Content-Range", "Content-Length", "ETag"],
        maxAge: "1 day",
      },
    });

    return {
      introVideoBucket: introVideos.name,
      introVideoBaseUrl: $interpolate`https://${introVideos.name}.s3.${aws.getRegionOutput().name}.amazonaws.com`,
      api: chatFunction.url,
      chatHistory: chatHistoryFunction.url,
      userAdmin: userAdminFunction.url,
    };
  },
});