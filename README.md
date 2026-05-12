# CMU Communication Intelligence

A modern web application built with React + TypeScript frontend, utilizing AWS Amplify for authentication.

## Architecture

- **Frontend**: React + TypeScript + Vite
- **Backend**: SST + Golang Lambda (coming soon)
- **Authentication**: AWS Amplify (Amazon Cognito)
- **Deployment**: AWS Amplify Hosting

## Getting Started

### Prerequisites

- Node.js >= 20.20.0
- pnpm >= 9.0.0

### Installation

1. Clone the repository:
```bash
git clone https://github.com/sai-phyo-hein/cmu-comm-intelligence.git
cd cmu-comm-intelligence
```

2. Install dependencies:
```bash
pnpm install
```

3. Set up environment variables:
```bash
cp .env.example .env.local
```

### Development

Run the frontend:
```bash
pnpm dev
```

The frontend will be available at `http://localhost:5173`

### Building for Production

```bash
pnpm build
```

## Project Structure

```
.
├── src/                 # React frontend source
│   ├── App.tsx          # Main app component
│   └── main.tsx         # Entry point
├── amplify/             # AWS Amplify configuration
│   ├── auth/            # Authentication resources
│   └── backend.ts       # Backend definition
└── package.json         # Frontend dependencies
```

## Deployment

The application is configured for deployment on AWS Amplify. The build configuration is defined in `amplify.yml`.

## License

This project is licensed under the MIT-0 License. See the LICENSE file for details.