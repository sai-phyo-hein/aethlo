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
  console.log("1. Calling Lambda URL:", functionUrl);

  let response: Response;
  try {
    response = await fetch(functionUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    console.log("2. Got response:", response.status, response.ok);
    console.log("3. Has body?", !!response.body);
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

  console.log("5. Starting stream read loop...");

  while (true) {
    let done: boolean, value: Uint8Array | undefined;
    try {
      ({ done, value } = await reader.read());
    } catch (err) {
      console.error("6. reader.read() threw:", err);
      break;
    }

    console.log(`7. Read chunk #${++chunkCount} — done=${done}, bytes=${value?.length ?? 0}`);
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    console.log("8. Buffer so far:", buffer);

    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const json = JSON.parse(line.trim());
        console.log("9. Parsed chunk:", json);
        if (onChunk) onChunk(json);
      } catch (e) {
        console.error("10. JSON parse error on line:", line, e);
      }
    }
  }

  console.log("11. Stream ended. Total chunks read:", chunkCount);
};
