# Athelo: Community Intelligence Platform

A modern web application for querying and reasoning over knowledge graphs using multi-agent AI systems.

## Features

- 🤖 **Multi-Agent AI Reasoning** - Orchestrator → Workers → Synthesizer workflow
- 💬 **Interactive Chat Interface** - Clean, modern UI with thinking logs
- 📊 **Knowledge Graph Integration** - Connects to Qdrant (vector DB) and Neo4j (graph DB)
- ⚡ **Serverless Architecture** - AWS Amplify + Go Lambda functions
- 🎨 **Dark Mode Support** - Beautiful UI with light/dark themes
- 🔐 **Authentication** - Secure user authentication with AWS Amplify

## Tech Stack

### Frontend
- React 18 + TypeScript
- Vite for fast development
- Tailwind CSS for styling
- Lucide React icons
- AWS Amplify for auth and API calls

### Backend
- **Go 1.21** - Lambda function runtime
- **AWS Amplify Gen 2** - Backend infrastructure
- **Qdrant** - Vector database for entity/predicate search
- **Neo4j** - Graph database for knowledge graph
- **OpenAI GPT-4** - LLM for reasoning (configurable)

## Getting Started

### Prerequisites

- Node.js >= 20.20.0
- npm >= 10.8.0
- Go >= 1.21
- AWS Account with Amplify configured
- Qdrant database instance
- Neo4j database instance
- OpenRouter API key (or other LLM provider)

### AWS Account Setup

**Configure AWS CLI:**

```bash
aws configure --profile <name>
# Enter your AWS Access Key ID
# Enter your AWS Secret Access Key
# Default region: ap-southeast-1
# Default output format: json
```

**Bootstrap CDK (one-time setup):**

```bash
AWS_PROFILE=<name> npx cdk bootstrap aws://YOUR_ACCOUNT_ID/ap-southeast-1
```

Replace `YOUR_ACCOUNT_ID` with your AWS account ID (find it with: `aws sts get-caller-identity --profile <name>`)

### Installation

1. **Clone the repository**

```bash
git clone https://github.com/sai-phyo-hein/cmu-comm-intelligence.git
cd cmu-comm-intelligence
```

2. **Install frontend dependencies**

```bash
npm install
```

3. **Set secrets in AWS Secrets Manager**

```bash
AWS_PROFILE=<name> aws secretsmanager create-secret --name /amplify/secrets/QDRANT_URL --secret-string "your-qdrant-url" --region ap-southeast-1
AWS_PROFILE=<name> aws secretsmanager create-secret --name /amplify/secrets/QDRANT_API_KEY --secret-string "your-qdrant-api-key" --region ap-southeast-1
AWS_PROFILE=<name> aws secretsmanager create-secret --name /amplify/secrets/NEO4J_URI --secret-string "your-neo4j-uri" --region ap-southeast-1
AWS_PROFILE=<name> aws secretsmanager create-secret --name /amplify/secrets/NEO4J_USER --secret-string "neo4j" --region ap-southeast-1
AWS_PROFILE=<name> aws secretsmanager create-secret --name /amplify/secrets/NEO4J_PASSWORD --secret-string "your-neo4j-password" --region ap-southeast-1
AWS_PROFILE=<name> aws secretsmanager create-secret --name /amplify/secrets/OPENROUTER_API_KEY --secret-string "your-openrouter-api-key" --region ap-southeast-1
```

Replace the placeholder values with your actual credentials. See `amplify/.env.example` for reference.

4. **Build the SST Lambda function**

```bash
cd cmu-comm-intelligence
AWS_PROFILE=<name> npx sst deploy --stage <stack_name e.g. staging>
```

5. **Start the development server**

```bash
AWS_PROFILE=<name> npx ampx sandbox &
npm run dev
```

6. **Open your browser** at `http://localhost:5173`

## Development

See the [Lambda README](amplify/functions/kg-reasoning-handler/README.md) for detailed backend development instructions.

## License

MIT
