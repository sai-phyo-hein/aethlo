/**
 * Aggregated-results S3 persistence.
 *
 * NEW MODULE. Uploads each turn's aggregated markdown file (the
 * aggregator's single ranked/deduplicated/community-grouped output — see
 * aggregator.ts) to a DEDICATED S3 bucket, separate from S3_BUCKET (which
 * holds source documents — see chunk-tools.ts). These are different kinds
 * of data with different lifecycles: source documents are the corpus
 * itself; aggregated results are per-turn derived artifacts, one per chat
 * message, that exist so a LATER turn can reference what was actually
 * retrieved without re-running the whole retrieval pipeline.
 *
 * This is the persistence layer the follow-up-question skip-retrieval
 * feature depends on (see multi-agent-workflow.ts's classifyAndExpandNode
 * and the skippedRetrieval state field): without a durable copy of what
 * was retrieved, a later turn has nothing to reuse once the Lambda
 * invocation that produced it ends and /tmp is gone.
 *
 * CREDENTIALS: same as chunk-tools.ts — the Lambda execution role via the
 * AWS SDK v3's default credential provider chain, no explicit keys.
 */

import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import * as fs from "fs/promises";

let _s3Client: S3Client | null = null;

function getS3Client(): S3Client {
  if (!_s3Client) {
    _s3Client = new S3Client(
      process.env.AWS_REGION ? { region: process.env.AWS_REGION } : {}
    );
  }
  return _s3Client;
}

function getBucket(): string | undefined {
  return process.env.AGGREGATED_RESULTS_BUCKET;
}

/**
 * Build the S3 key for one turn's aggregated file: one object per chat
 * turn, grouped under its session, so a session's full retrieval history
 * is browsable/auditable as a simple prefix listing if ever needed.
 */
function buildKey(chatSessionId: string, chatTime: string): string {
  // chatTime is already an ISO timestamp (see index.ts) — safe to use
  // directly as a key segment without further encoding beyond what S3
  // itself requires (colons are valid in S3 keys).
  return `${chatSessionId}/${chatTime}.md`;
}

/**
 * Upload one turn's aggregated markdown file to S3. Best-effort: a
 * missing bucket env var or an upload failure must never break the
 * synthesizer's ability to answer using the LOCAL copy it already has —
 * this is purely about making the content available to a FUTURE turn,
 * not the current one.
 *
 * @param localFilepath - The aggregator's local /tmp output file
 * @param chatSessionId - Session this turn belongs to
 * @param chatTime - This turn's timestamp (same value persisted to
 *   DynamoDB for the turn — see index.ts's persistChatTurn), used as the
 *   S3 key so the two records line up exactly.
 * @returns The S3 key (NOT a full s3:// URI — the bucket is implied by
 *   AGGREGATED_RESULTS_BUCKET and resolved again on read) on success, or
 *   null if the bucket isn't configured or the upload failed.
 */
export async function uploadAggregatedFile(
  localFilepath: string,
  chatSessionId: string,
  chatTime: string
): Promise<string | null> {
  const bucket = getBucket();
  if (!bucket) {
    console.warn("[AggregatedStore] AGGREGATED_RESULTS_BUCKET not set; skipping S3 persist");
    return null;
  }

  let content: string;
  try {
    content = await fs.readFile(localFilepath, "utf-8");
  } catch (e) {
    console.error(`[AggregatedStore] Failed to read local aggregated file ${localFilepath}:`, e);
    return null;
  }

  const key = buildKey(chatSessionId, chatTime);

  try {
    await getS3Client().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: content,
        ContentType: "text/markdown; charset=utf-8",
      })
    );
    return key;
  } catch (e) {
    console.error(`[AggregatedStore] Failed to upload aggregated file to S3:`, e);
    return null;
  }
}

/**
 * Fetch a previously-uploaded aggregated file's content by its S3 key
 * (the same key uploadAggregatedFile returned and that was persisted to
 * DynamoDB for that turn).
 *
 * Used by the follow-up skip-retrieval path: when the current question is
 * classified as a follow-up AND the previous turn has an aggregatedS3Path
 * on record, this fetches that exact content to feed the synthesizer
 * directly, with no retrieval pipeline run at all.
 *
 * Returns null on any failure (missing bucket config, key not found,
 * network error) — callers MUST treat null as "nothing to reuse" and fall
 * back to running the full pipeline, never guess at content that isn't
 * actually there.
 */
export async function fetchAggregatedFile(s3Key: string): Promise<string | null> {
  const bucket = getBucket();
  if (!bucket) {
    console.warn("[AggregatedStore] AGGREGATED_RESULTS_BUCKET not set; cannot fetch previous turn's content");
    return null;
  }

  try {
    const response = await getS3Client().send(
      new GetObjectCommand({ Bucket: bucket, Key: s3Key })
    );
    const body = response.Body as any;
    if (typeof body?.transformToString === "function") {
      return await body.transformToString("utf-8");
    }
    // Fallback: manual stream collection (Node.js Readable).
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf-8");
  } catch (e) {
    console.error(`[AggregatedStore] Failed to fetch aggregated file s3://${bucket}/${s3Key}:`, e);
    return null;
  }
}