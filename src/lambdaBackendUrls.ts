// Lambda Function URLs
// Update these after deploying your backend with: npx sst deploy
// (each URL is emitted to .sst/outputs.json after deploy — copy it here)

export const LAMBDA_URLS = {
  // Streaming chat handler (ChatHandler).
  kgReasoningHandler: 'https://pilp5dwjxdovon7pr2ugox35ui0caphg.lambda-url.ap-southeast-1.on.aws/',
  // Non-streaming read API (ChatHistory): lists + loads chat sessions.
  // Populated from .sst/outputs.json["chatHistory"] after `npx sst deploy`.
  chatHistory: 'https://bb6dmyxa67kubv2wapdj3cpaga0ttdpm.lambda-url.ap-southeast-1.on.aws/',
  // Admin-only user whitelist API (UserAdmin), behind the "Manage Users" menu.
  // Populated from .sst/outputs.json["userAdmin"] after `npx sst deploy`.
  userAdmin: 'https://pcshhwla6ecdiih7a2acrkptpu0mcmak.lambda-url.ap-southeast-1.on.aws/',
};
