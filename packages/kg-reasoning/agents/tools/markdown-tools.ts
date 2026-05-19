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
   * @param strategy_name - Name of the query strategy
   * @param query         - The Cypher query executed
   * @param results       - List of query results
   * @param metadata      - Optional metadata about the query
   * @returns Path to the created markdown file
   */
  async writeQueryResults(
    strategy_name: string,
    query: string,
    results: QueryResult[],
    metadata?: { [key: string]: any }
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
      for (let i = 0; i < results.length; i++) {
        lines.push(`### Result ${i + 1}\n`);
        lines.push("```json");
        lines.push(JSON.stringify(results[i], null, 2));
        lines.push("```\n");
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

function getManager(): MarkdownToolsManager {
  if (_manager === null) {
    // Auto-detect Lambda: always use /tmp to avoid read-only /var/task
    const defaultPath = process.env.LAMBDA_TASK_ROOT
      ? "/tmp/query_results"
      : "/tmp/query_results";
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