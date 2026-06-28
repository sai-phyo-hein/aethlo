/**
 * Markdown tools for multi-agent reasoning system.
 *
 * Provides LangChain tools for writing and reading query results in markdown format.
 * Used to store intermediate results and enable answer synthesis.
 *
 * Fixes applied vs original:
 *  - All tool schema fields renamed to snake_case for OpenAI spec compliance
 *  - Default output dir always uses /tmp (Lambda /var/task is read-only)
 *  - existsSync replaced with async fs.access to avoid blocking the event loop
 *  - listQueryResults handler receives the (unused) input arg to satisfy tool() signature
 *  - setMarkdownManager now called automatically on first getManager() if LAMBDA_TASK_ROOT
 *    is set, so the caller doesn't have to remember to call it
 *  - writeQueryResults now slims raw Neo4j rows before serialising: strips embedding
 *    vectors, sparse index arrays, raw source text, and internal integer IDs so that
 *    the synthesizer context window is not exhausted by bloated result payloads.
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { mkdir, readFile, writeFile, readdir, stat, access } from "fs/promises";
import { join } from "path";

type QueryResult = { [key: string]: any };

interface FileInfo {
  filename: string;
  path: string;
  size: number;
  modified: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Slim helpers
// ─────────────────────────────────────────────────────────────────────────────

// Node properties kept for synthesis — everything else is dropped.
// canonical_id and name identify the entity; type describes what it is.
const KEEP_NODE_PROPS = new Set(["name", "canonical_id", "type"]);

// Relationship properties EXCLUDED from the surfaced "properties" object —
// everything else passes through. This mirrors markdown_tools.py's
// _REL_PROPERTY_EXCLUDE exactly:
//   - community_id, chunk_id: already surfaced as their own top-level
//     fields elsewhere in the slimmed result, excluded here to avoid
//     duplication.
//   - updated_at, label, status: graph-builder bookkeeping rather than
//     semantic content. Observed data shows updated_at carrying the
//     literal unevaluated string "datetime()" (not a real timestamp — a
//     bug upstream in whatever wrote it), label duplicating the
//     predicate's own type as an internal category tag, and status being
//     a lifecycle flag ("Current") rather than a fact about the
//     relationship. None of these are the attribute/causal-link/
//     temporal-link content this module exists to preserve.
//
// This was previously a KEEP-list containing only "community_id" — that
// silently dropped every other genuine edge property (attribute, causal
// weight, temporal link, or anything else the graph builder wrote) before
// a worker's markdown file was even created. The exclusion-list approach
// is deliberately unconditional beyond what's listed above: edges carry
// these properties inconsistently (some triples have a causal weight,
// some don't; field names aren't guaranteed to match a requested key
// exactly), so this passes through whatever actually exists rather than
// guessing names.
const REL_PROPERTY_EXCLUDE = new Set([
  "community_id", "chunk_id",
  "updated_at", "label", "status",
]);

/** Extract only name, canonical_id, type from a node. */
function slimNode(value: any): Record<string, any> {
  const props = value.properties ?? {};
  const out: Record<string, any> = {};
  for (const k of KEEP_NODE_PROPS) if (k in props) out[k] = props[k];
  return out;
}

/**
 * Extract the predicate name from a serialized relationship.
 *
 * neo4j-tools' serializeValue writes the Neo4j relationship type under the
 * camelCase key `typeName`; the Python original this module mirrors used
 * snake_case `type_name`. Accept either. Do NOT fall back to `value.type` —
 * that is the structural discriminator ("node"|"relationship"|"path"), not a
 * predicate, and was the cause of every triple rendering as
 * `subj -> (relationship) -> obj` (see the slimResult triple / slimPath hop
 * paths, both of which route through here).
 */
function slimRelType(value: any): string {
  return value.type_name ?? value.typeName ?? "";
}

/** Extract community_id from a relationship, or null. */
function slimRelCommunity(value: any): string | null {
  return (value.properties ?? {}).community_id ?? null;
}

/** Extract chunk_id from a relationship, or null. Same pattern as
 * slimRelCommunity — lets slimPath surface each hop's chunk_id as its own
 * top-level field, exactly how slimResult already does for triples,
 * instead of relying on slimRelProperties (which deliberately excludes
 * chunk_id from the generic properties passthrough to avoid duplicating
 * it there). */
function slimRelChunkId(value: any): any {
  return (value.properties ?? {}).chunk_id ?? null;
}

/**
 * Return every relationship property NOT already broken out separately
 * (community_id, chunk_id) and not graph-builder bookkeeping (updated_at,
 * label, status) — e.g. attribute, causal_link/weight, temporal_link, or
 * any other genuine edge property the graph builder wrote, whatever its
 * name. This is what carries predicate attributes, causal-link weights,
 * and temporal links through to the aggregator/synthesizer.
 *
 * Mirrors markdown_tools.py::_slim_rel_properties exactly.
 */
function slimRelProperties(value: any): Record<string, any> {
  const props = value.properties ?? {};
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(props)) {
    if (!REL_PROPERTY_EXCLUDE.has(k)) out[k] = v;
  }
  return out;
}

/**
 * Render a path as an ordered chain: [node, predicateEntry, node, predicateEntry, node, ...].
 *
 * Preserves connectivity — the synthesizer reads the chain left-to-right and
 * knows exactly which nodes are joined by which predicate, rather than receiving
 * two separate parallel arrays of nodes and relationships.
 *
 * Each predicateEntry is { predicate: "REL_TYPE", chunk_id?, properties?: {...} } —
 * NOT a bare string — so any genuine edge property (weight, temporal
 * marker, etc.) on a path hop survives through to the synthesizer the
 * same way a direct triple's properties do. chunk_id is surfaced the same
 * top-level way slimResult already does for triples — without it, the
 * aggregator's per-hop embedding-similarity lookup has nothing to key
 * into, and a path's relevance can only ever be judged on lexical overlap
 * of its node names. properties/chunk_id are only included when present,
 * so hops without extra attributes or evidence don't carry noisy
 * placeholders.
 *
 * community_ids and chunk_ids are both path-level, deduplicated lists —
 * a multi-hop path can cross community boundaries or be evidenced by more
 * than one source chunk, one per hop.
 */
function slimPath(value: any): Record<string, any> {
  const nodes: any[] = value.nodes ?? [];
  const rels:  any[] = value.relationships ?? [];
  if (nodes.length === 0) return { chain: [], community_ids: [], chunk_ids: [] };
  const chain: any[] = [slimNode(nodes[0])];
  for (let i = 0; i < rels.length; i++) {
    const relEntry: Record<string, any> = { predicate: slimRelType(rels[i]) };
    const chunkId = slimRelChunkId(rels[i]);
    if (chunkId !== null && chunkId !== "") relEntry.chunk_id = chunkId;
    const extraProps = slimRelProperties(rels[i]);
    if (Object.keys(extraProps).length > 0) relEntry.properties = extraProps;
    chain.push(relEntry);
    if (i + 1 < nodes.length) chain.push(slimNode(nodes[i + 1]));
  }
  const communitySet = new Set(
    rels.map(slimRelCommunity).filter((c): c is string => c !== null)
  );
  const chunkIdSet = new Set(
    rels.map(slimRelChunkId).filter((c) => c !== null && c !== "").map(String)
  );
  return { chain, community_ids: [...communitySet], chunk_ids: [...chunkIdSet] };
}

/** Slim a single Neo4j value — used for non-triple row fields. */
function slimValue(value: any): any {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const nodeType = value.type;
  if (nodeType === "node")         return slimNode(value);
  if (nodeType === "relationship") {
    const entry: Record<string, any> = {
      predicate: slimRelType(value),
      community_id: slimRelCommunity(value),
    };
    const extraProps = slimRelProperties(value);
    if (Object.keys(extraProps).length > 0) entry.properties = extraProps;
    return entry;
  }
  if (nodeType === "path")         return slimPath(value);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value)) out[k] = slimValue(v);
  return out;
}

/**
 * Slim one raw Neo4j result row.
 *
 * Detects the common subject/r/object triple shape and renders it as:
 *   { subject: {name, canonical_id, type},
 *     predicate: "REL_TYPE",
 *     object: {name, canonical_id, type},
 *     community_id: "...",
 *     chunk_id: ...,
 *     properties?: {...} }
 *
 * properties carries any genuine edge attribute (causal weight, temporal
 * marker, etc.) — only included when the relationship actually has one,
 * via slimRelProperties' exclusion-list approach (see above).
 *
 * Path rows are rendered as a chain list so connectivity is explicit.
 * All other shapes are slimmed field-by-field.
 */
function slimResult(result: QueryResult): QueryResult {
  const subj = result.subject;
  const rel  = result.r;
  const obj  = result.object;
  if (
    subj && rel && obj &&
    typeof subj === "object" && subj.type === "node" &&
    typeof rel  === "object" && rel.type  === "relationship" &&
    typeof obj  === "object" && obj.type  === "node"
  ) {
    const community_id = result.community_id ?? slimRelCommunity(rel);
    const chunk_id = (rel.properties ?? {}).chunk_id ?? null;
    const slimmed: QueryResult = {
      subject:      slimNode(subj),
      predicate:    slimRelType(rel),
      object:       slimNode(obj),
      community_id,
      chunk_id,
    };
    const extraProps = slimRelProperties(rel);
    if (Object.keys(extraProps).length > 0) slimmed.properties = extraProps;
    return slimmed;
  }
  // Path rows: keep only the path key (rendered as a chain), drop "rels"
  // which is the raw relationships(path) column and duplicates the chain.
  //
  // IMPORTANT: this preserves the SAME wrapper shape as the Python build
  // ({ [pathKey]: {...} }) — callers downstream (aggregator, synthesizer)
  // must unwrap through this "p"/"path" key, never assume "chain" sits at
  // the top level of the result. This wrapper is exactly what caused the
  // original Python aggregator bug (path results scored as 0.429 flat,
  // grouped under "unknown") when every path-handling function checked
  // "chain" in result directly instead of unwrapping first — fixed there
  // via aggregator._unwrap_path; any TS port of the aggregator MUST do
  // the equivalent unwrap, not assume this wrapper doesn't exist.
  const pathKey = "path" in result ? "path" : "p" in result ? "p" : null;
  if (pathKey) {
    return { [pathKey]: slimValue(result[pathKey]) };
  }
  const out: QueryResult = {};
  for (const [k, v] of Object.entries(result)) out[k] = slimValue(v);
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Manager class
// ─────────────────────────────────────────────────────────────────────────────

export class MarkdownToolsManager {
  private outputDir: string;

  /**
   * @param outputDir - Directory for markdown output files.
   *                    Defaults to /tmp/query_results (safe on Lambda).
   */
  constructor(outputDir?: string) {
    this.outputDir = outputDir ?? "/tmp/query_results";
    // Kick off directory creation — errors are caught inside ensureOutputDir
    this.ensureOutputDir();
  }

  /**
   * Public accessor for the output directory — needed by aggregator.ts,
   * which writes its own custom-named file ({timestamp}_aggregated_ranked.md)
   * directly rather than through writeQueryResults' filename convention.
   */
  getOutputDir(): string {
    return this.outputDir;
  }

  private async ensureOutputDir(): Promise<void> {
    try {
      await mkdir(this.outputDir, { recursive: true });
    } catch {
      // Already exists or unrecoverable — individual methods will surface real errors
    }
  }

  /**
   * Check whether a file path exists without blocking the event loop.
   */
  private async fileExists(filepath: string): Promise<boolean> {
    try {
      await access(filepath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Write query results to a markdown file.
   *
   * Raw Neo4j results are slimmed before writing: embedding vectors, sparse
   * index arrays, raw source text, and internal integer IDs are stripped.
   * This keeps each result row to the fields that matter for synthesis
   * (names, canonical_ids, labels, predicate type, community_id) and avoids
   * exhausting the synthesizer context window.
   *
   * @param strategy_name - Name of the query strategy
   * @param query         - The Cypher query executed
   * @param results       - List of query results (raw from Neo4j)
   * @param metadata      - Optional metadata about the query
   * @returns Path to the created markdown file
   */
  async writeQueryResults(
    strategy_name: string,
    query: string,
    results: QueryResult[],
    metadata?: { [key: string]: any },
    chunkTexts?: { [chunkId: string]: { community_id?: string | null; text: string } }
  ): Promise<string> {
    await this.ensureOutputDir();

    const timestamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\..+/, "")
      .replace("T", "_");
    const safeName = strategy_name.replace(/[^a-zA-Z0-9]/g, "_");
    const filename = `${timestamp}_${safeName}.md`;
    const filepath = join(this.outputDir, filename);

    const lines: string[] = [];
    lines.push(`# Query Results: ${strategy_name}\n`);
    lines.push(`**Timestamp:** ${new Date().toISOString()}\n`);

    if (metadata && Object.keys(metadata).length > 0) {
      lines.push("## Metadata\n");
      for (const [key, value] of Object.entries(metadata)) {
        lines.push(`- **${key}:** ${JSON.stringify(value)}`);
      }
      lines.push("\n");
    }

    lines.push("## Query\n");
    lines.push("```cypher");
    lines.push(query);
    lines.push("```\n");

    lines.push(`## Results (${results.length} records)\n`);

    if (!results || results.length === 0) {
      lines.push("*No results found*\n");
    } else if ("error" in results[0]) {
      lines.push("### Error\n");
      lines.push(`\`\`\`\n${results[0].error}\n\`\`\`\n`);
    } else {
      // Slim raw Neo4j rows before serialising: drops embeddings, sparse arrays,
      // raw source text, and internal integer IDs. Keeps everything the
      // synthesizer needs (names, canonical_ids, labels, predicate type,
      // community_id). Prevents a single strategy's output from exhausting the
      // synthesizer's context window.
      const slimmed = results.map(slimResult);
      for (let i = 0; i < slimmed.length; i++) {
        lines.push(`### Result ${i + 1}\n`);
        lines.push("```json");
        lines.push(JSON.stringify(slimmed[i], null, 2));
        lines.push("```\n");
      }
    }

    // Worker-fetched chunk texts — keyed by chunk_id, written with explicit
    // markers so the aggregator can extract them via extractChunkTextsFromFile.
    // Only written when the worker actually fetched any; no section is emitted
    // when chunkTexts is empty so files without this section parse cleanly.
    if (chunkTexts && Object.keys(chunkTexts).length > 0) {
      lines.push("## Chunk Texts\n");
      for (const [chunkId, entry] of Object.entries(chunkTexts)) {
        if (!entry.text) continue;
        lines.push(`<!-- CHUNK_START: ${chunkId} community: ${entry.community_id ?? ""} -->`);
        lines.push(entry.text);
        lines.push(`<!-- CHUNK_END: ${chunkId} -->`);
        lines.push("");
      }
    }

    await writeFile(filepath, lines.join("\n"), "utf-8");
    return filepath;
  }

  /**
   * Read query results from markdown file(s).
   *
   * @param filepath        - Specific file to read; if omitted reads the 10 most recent files
   * @param maxCharsPerFile - Character cap per file (default 8000)
   * @param maxTotalChars   - Total character cap across all files (default 40000)
   */
  async readQueryResults(
    filepath?: string,
    maxCharsPerFile = 8000,
    maxTotalChars = 40000
  ): Promise<string> {
    if (filepath) {
      if (!(await this.fileExists(filepath))) {
        return `Error: File not found: ${filepath}`;
      }
      let content = await readFile(filepath, "utf-8");
      if (content.length > maxCharsPerFile) {
        content = content.substring(0, maxCharsPerFile) + "\n\n*[Content truncated for length]*";
      }
      return content;
    }

    // Read all markdown files in output directory
    await this.ensureOutputDir();

    let files: string[];
    try {
      files = await readdir(this.outputDir);
    } catch {
      return "No query result files found.";
    }

    const mdFiles = files.filter((f) => f.endsWith(".md"));
    if (mdFiles.length === 0) {
      return "No query result files found.";
    }

    // Sort by modification time (most recent first)
    const filesWithStats = await Promise.all(
      mdFiles.map(async (f) => {
        const fullPath = join(this.outputDir, f);
        const stats = await stat(fullPath);
        return { name: f, path: fullPath, mtime: stats.mtimeMs };
      })
    );
    filesWithStats.sort((a, b) => b.mtime - a.mtime);

    const combined: string[] = [];
    let totalChars = 0;

    for (const file of filesWithStats.slice(0, 10)) {
      if (totalChars >= maxTotalChars) {
        combined.push("\n*[Remaining files omitted — size limit reached]*\n");
        break;
      }

      const header = `\n---\n## File: ${file.name}\n---\n`;
      let content = await readFile(file.path, "utf-8");

      if (content.length > maxCharsPerFile) {
        content = content.substring(0, maxCharsPerFile) + "\n\n*[Content truncated for length]*";
      }

      const remaining = maxTotalChars - totalChars;
      if (content.length > remaining) {
        content = content.substring(0, remaining) + "\n\n*[Content truncated for length]*";
      }

      combined.push(header + content);
      totalChars += header.length + content.length;
    }

    return combined.join("\n");
  }

  /**
   * List all query result markdown files in the output directory.
   */
  async listQueryResults(): Promise<FileInfo[]> {
    await this.ensureOutputDir();

    let files: string[];
    try {
      files = await readdir(this.outputDir);
    } catch {
      return [];
    }

    const mdFiles = files.filter((f) => f.endsWith(".md"));

    const filesInfo = await Promise.all(
      mdFiles.map(async (f) => {
        const fullPath = join(this.outputDir, f);
        const stats = await stat(fullPath);
        return {
          filename: f,
          path: fullPath,
          size: stats.size,
          modified: new Date(stats.mtimeMs).toISOString(),
          mtime: stats.mtimeMs,
        };
      })
    );

    filesInfo.sort((a, b) => b.mtime - a.mtime);
    return filesInfo.map(({ mtime, ...rest }) => rest);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Singleton manager
// ─────────────────────────────────────────────────────────────────────────────

let _manager: MarkdownToolsManager | null = null;

export function getManager(): MarkdownToolsManager {
  if (_manager === null) {
    const defaultPath = "/tmp/query_results";
    _manager = new MarkdownToolsManager(defaultPath);
  }
  return _manager;
}

/**
 * Configure the global manager with a request-scoped output directory.
 * Call this at the start of each Lambda invocation to isolate results per request.
 *
 * @param requestId - Optional request ID; files will be written to /tmp/<requestId>/query_results
 */
export function setMarkdownManager(requestId?: string): void {
  const basePath = requestId
    ? `/tmp/${requestId}/query_results`
    : "/tmp/query_results";
  _manager = new MarkdownToolsManager(basePath);
}

/**
 * Reset the global manager (useful between requests or in tests).
 */
export function resetMarkdownManager(): void {
  _manager = null;
}

// ─────────────────────────────────────────────────────────────────────────────
// LangChain tool() exports
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Write Neo4j query results to a markdown file for later synthesis.
 * The synthesizer agent reads these files to generate the final answer.
 */
export const writeQueryResults = tool(
  async (input: {
    strategy_name: string;
    query: string;
    results: string;
    metadata?: string;
  }): Promise<string> => {
    const manager = getManager();

    let resultsList: QueryResult[];
    try {
      resultsList = JSON.parse(input.results);
    } catch {
      resultsList = [{ error: "Failed to parse results", raw: input.results }];
    }

    let metadataDict: { [key: string]: any } = {};
    if (input.metadata) {
      try {
        metadataDict = JSON.parse(input.metadata);
      } catch {
        // Keep empty object on parse failure
      }
    }

    const filepath = await manager.writeQueryResults(
      input.strategy_name,
      input.query,
      resultsList,
      metadataDict
    );

    return `Results written to: ${filepath}`;
  },
  {
    name: "write_query_results",
    description:
      "Write Neo4j query results to a markdown file for later synthesis. " +
      "Use this to store results from Cypher queries so the synthesizer agent can read them. " +
      "Pass results as a JSON string.",
    schema: z.object({
      strategy_name: z
        .string()
        .describe('Name describing the query strategy (e.g. "direct_entities", "expanded_graph")'),
      query: z
        .string()
        .describe("The Cypher query that was executed"),
      results: z
        .string()
        .describe("JSON string of query results from Neo4j"),
      metadata: z
        .string()
        .optional()
        .describe('Optional JSON string with additional metadata (e.g. \'{"depth": 2}\')'),
    }),
  }
);

/**
 * Read previously stored query results from markdown files.
 * Provide a filepath to read a specific file, or omit to read all recent files.
 */
export const readQueryResults = tool(
  async (input: { filepath?: string }): Promise<string> => {
    const manager = getManager();
    return manager.readQueryResults(input.filepath || undefined);
  },
  {
    name: "read_query_results",
    description:
      "Read previously stored query results from markdown files. " +
      "Provide filepath to read a specific file, or leave empty to read all recent files. " +
      "Use this during synthesis to gather all worker results before generating the final answer.",
    schema: z.object({
      filepath: z
        .string()
        .optional()
        .describe("Specific file path to read (omit to read all recent files)"),
    }),
  }
);

/**
 * List all available query result markdown files.
 * Use this before read_query_results to see what files exist.
 */
export const listQueryResults = tool(
  async (_input: Record<string, never>): Promise<string> => {
    const manager = getManager();
    const files = await manager.listQueryResults();
    return JSON.stringify(files, null, 2);
  },
  {
    name: "list_query_results",
    description:
      "List all available query result markdown files. " +
      "Use this before read_query_results to see what files exist and their sizes.",
    schema: z.object({}),
  }
);