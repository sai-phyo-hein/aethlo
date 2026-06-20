/**
 * S3 chunk retrieval tools for multi-agent reasoning system.
 *
 * NEW MODULE — TS port of chunk_tools.py.
 *
 * Chunks are stored in S3 at:
 *     s3://{S3_BUCKET}/{community_id}/chunk_{chunk_id:03d}.txt
 *
 * community_id and chunk_id both live as properties on Neo4j relationship
 * edges (written by the graph builder: edge_props.chunk_id, edge_props.community_id).
 * They are NOT Qdrant point IDs.
 *
 * So the retrieval path for "get the source text behind a graph triple" is:
 *     Neo4j edge -> r.community_id + r.chunk_id -> S3 key -> raw chunk text
 *
 * This gives the synthesizer the actual source sentences, not just the
 * entity and predicate names extracted from them.
 *
 * ONLY fetchS3Chunks is ported here. The Python module also defines
 * fetch_surrounding_s3_chunks and get_chunk_refs_from_neo4j_results, but
 * neither has any caller anywhere in the final architecture — both were
 * built for the surround_s3_chunks/fetch_s3_chunks WORKER TOOLS, which were
 * removed when the orchestrator's vocabulary was restricted to
 * graph_hop/find_paths/community_explore only. The preprocessor's own S3
 * fetch step (calling fetchS3Chunks directly, with refs built from its own
 * already-known community_id/chunk_id pairs) made that Neo4j-requery path
 * obsolete. Porting dead code forward would just create dead code in two
 * languages instead of one — confirmed with the user before this decision.
 *
 * CREDENTIALS: unlike the Python module (explicit AWS_ACCESS_KEY_ID /
 * AWS_SECRET_ACCESS_KEY env vars), this uses the Lambda execution role via
 * the AWS SDK v3's default credential provider chain — the standard pattern
 * for AWS-native S3 access from Lambda, requiring no explicit keys. This
 * mirrors how model-setup.ts/chat-history.ts/index.ts already access other
 * AWS services in this codebase (DynamoDB, Secrets Manager) without
 * threading explicit credentials through.
 */

import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface ChunkRef {
  community_id: string;
  chunk_id: number;
}

export interface FetchedChunk {
  community_id: string;
  chunk_id: number;
  s3_key: string;
  text: string;
  error?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// S3 client (lazy singleton — same pattern as the other tool managers in
// this codebase: created on first use, reused across warm invocations)
// ─────────────────────────────────────────────────────────────────────────────

let _s3Client: S3Client | null = null;

function getS3Client(): S3Client {
  if (!_s3Client) {
    // No explicit credentials — the SDK's default provider chain picks up
    // the Lambda execution role automatically. region defaults from the
    // Lambda runtime's AWS_REGION env var if not set here; only set it
    // explicitly if a non-default region is required.
    _s3Client = new S3Client(
      process.env.AWS_REGION ? { region: process.env.AWS_REGION } : {}
    );
  }
  return _s3Client;
}

function getBucket(): string {
  // SOURCE_DOC_BUCKET, not S3_BUCKET — must match the env var name
  // sst.config.ts actually sets on ChatHandler. No hardcoded fallback:
  // if this isn't set, every fetch should fail loudly via the S3 client
  // itself (a real bucket-not-found/access error) rather than silently
  // resolving to a placeholder name like "document" that was never a
  // real bucket and would just produce a confusing NoSuchBucket error
  // further downstream instead of a clear "not configured" one here.
  const bucket = process.env.SOURCE_DOC_BUCKET;
  if (!bucket) {
    console.warn("[ChunkTools] SOURCE_DOC_BUCKET not set");
  }
  return bucket || "";
}

/**
 * Build the S3 object key for a chunk file.
 *
 * Matches the upload path in semantic_chunker.upload_chunks_to_s3:
 *     key = f"{community_id}/{fp.name}"
 * where fp.name is "chunk_001.txt", "chunk_002.txt", etc. — zero-padded to
 * 3 digits, matching Python's f"chunk_{chunk_id:03d}.txt" exactly.
 */
function s3Key(communityId: string, chunkId: number): string {
  const padded = String(chunkId).padStart(3, "0");
  return `${communityId}/chunk_${padded}.txt`;
}

/**
 * Read a GetObjectCommand response body (a ReadableStream / Node Readable
 * in the AWS SDK v3) into a UTF-8 string. The SDK's Body type varies by
 * runtime; this handles the Node.js Lambda runtime's stream shape.
 */
async function streamToString(body: any): Promise<string> {
  if (typeof body?.transformToString === "function") {
    // AWS SDK v3's SdkStreamMixin — present on Node, browser, and React
    // Native response bodies. Preferred path when available.
    return body.transformToString("utf-8");
  }
  // Fallback: manual stream collection (Node.js Readable).
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * Fetch raw source text for a list of (community_id, chunk_id) pairs from S3.
 *
 * Deduplicates by (community_id, chunk_id) before fetching — multiple
 * triples in a session often reference the same chunk, no need to fetch it
 * twice. Mirrors chunk_tools.py::fetch_s3_chunks exactly, including its
 * per-ref error handling: an individual chunk's fetch failure produces an
 * error entry for THAT chunk (text becomes "[fetch failed: ...]"), not a
 * thrown exception that would abort the whole batch.
 *
 * @param chunkRefs - List of {community_id, chunk_id} pairs, typically
 *   built from Neo4j edge properties (r.community_id, r.chunk_id) already
 *   known to the caller.
 * @param maxCharsPerChunk - Character cap per chunk to avoid oversized
 *   context (default 4000, matching Python's default).
 * @returns List of {community_id, chunk_id, s3_key, text, error?} — one
 *   entry per unique successfully-attempted ref. Returns a single-element
 *   list with only an `error` field (no community_id/chunk_id) if S3
 *   access fails at a level above individual chunks (e.g. credentials) —
 *   callers should check for that shape the same way preprocessor.py's
 *   _fetch_s3_chunk_texts checks `"error" in fetched[0] and "community_id" not in fetched[0]`.
 */
export async function fetchS3Chunks(
  chunkRefs: ChunkRef[],
  maxCharsPerChunk: number = 4000
): Promise<(FetchedChunk | { error: string; chunk_refs: ChunkRef[] })[]> {
  if (!chunkRefs.length) return [];

  const bucket = getBucket();
  if (!bucket) {
    return [{ error: "SOURCE_DOC_BUCKET not configured", chunk_refs: chunkRefs }];
  }

  const s3 = getS3Client();
  const results: FetchedChunk[] = [];

  // Deduplicate by (community_id, chunk_id).
  const seen = new Set<string>();

  for (const ref of chunkRefs) {
    const communityId = ref.community_id;
    const chunkId = ref.chunk_id;
    if (!communityId || chunkId === null || chunkId === undefined) continue;

    const keyTuple = `${communityId}::${chunkId}`;
    if (seen.has(keyTuple)) continue;
    seen.add(keyTuple);

    const key = s3Key(communityId, chunkId);

    try {
      const response = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: key })
      );
      let text = await streamToString(response.Body);
      if (text.length > maxCharsPerChunk) {
        text = text.substring(0, maxCharsPerChunk) + "\n\n[truncated]";
      }
      results.push({ community_id: communityId, chunk_id: chunkId, s3_key: key, text });
    } catch (e: any) {
      // Mirrors Python's separate ClientError vs generic-Exception branches
      // by using whatever error-code field the SDK exposes (Code/name),
      // falling back to the error's own message if neither is present.
      const code = e?.name || e?.Code || e?.code || "UnknownError";
      results.push({
        community_id: communityId,
        chunk_id: chunkId,
        s3_key: key,
        error: `S3 ${code}: ${e}`,
        text: `[fetch failed: ${code}]`,
      });
    }
  }

  return results;
}