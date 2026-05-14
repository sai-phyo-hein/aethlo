import { LAMBDA_URLS } from "../lambdaBackendUrls";

export interface ChatRequest {
  message: string;
  request_id: string;
}

export interface ChatResponse {
  [key: string]: any;
}

export const callLambdaChatHandler = async (
  request: ChatRequest,
  onChunk?: (data: any) => void
): Promise<void> => {
  const functionUrl = LAMBDA_URLS.kgReasoningHandler;

  let response: Response;
  try {
    response = await fetch(functionUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
  } catch (err) {
    console.error("FETCH FAILED (network/CORS):", err);
    throw err;
  }

  if (!response.ok || !response.body) {
    const text = await response.text();
    console.error("4. Bad response body:", text);
    throw new Error(`Lambda error: ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let chunkCount = 0;

  while (true) {
    let done: boolean, value: Uint8Array | undefined;
    try {
      ({ done, value } = await reader.read());
    } catch (err) {
      console.error("6. reader.read() threw:", err);
      break;
    }

    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const json = JSON.parse(line.trim());
        if (onChunk) onChunk(json);
      } catch (e) {
        console.error("10. JSON parse error on line:", line, e);
      }
    }
  }

};
