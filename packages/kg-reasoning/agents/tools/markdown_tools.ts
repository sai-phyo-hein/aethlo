/**
 * Markdown tools for multi-agent reasoning system.
 *
 * Provides LangChain tools for writing and reading query results in markdown format.
 * Used to store intermediate results and enable answer synthesis.
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { mkdir, readFile, writeFile, readdir, stat } from "fs/promises";
import { join } from "path";
import { existsSync } from "fs";

type QueryResult = { [key: string]: any };

interface FileInfo {
  filename: string;
  path: string;
  size: number;
  modified: string;
}

/**
 * Manager for markdown I/O operations.
 */
class MarkdownToolsManager {
  private outputDir: string;

  /**
   * Initialize markdown tools manager.
   *
   * @param outputDir - Directory for markdown output files
   */
  constructor(outputDir?: string) {
    if (outputDir) {
      this.outputDir = outputDir;
    } else {
      // Default to output directory in project root
      // Navigate from packages/kg-reasoning/agents/tools/ to project root
      const currentDir = __dirname;
      const projectRoot = join(currentDir, "../../../..");
      this.outputDir = join(projectRoot, "output", "query_results");
    }

    // Create output directory if it doesn't exist (async initialization handled in methods)
    this.ensureOutputDir();
  }

  /**
   * Ensure output directory exists.
   */
  private async ensureOutputDir(): Promise<void> {
    try {
      await mkdir(this.outputDir, { recursive: true });
    } catch (error) {
      // Directory might already exist, ignore error
    }
  }

  /**
   * Write query results to a markdown file.
   *
   * @param strategyName - Name of the query strategy
   * @param query - The Cypher query executed
   * @param results - List of query results
   * @param metadata - Optional metadata about the query
   * @returns Path to the created markdown file
   */
  async writeQueryResults(
    strategyName: string,
    query: string,
    results: QueryResult[],
    metadata?: { [key: string]: any }
  ): Promise<string> {
    await this.ensureOutputDir();

    // Create filename with timestamp
    const timestamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\..+/, "")
      .replace("T", "_");
    const safeName = strategyName.replace(/[^a-zA-Z0-9]/g, "_");
    const filename = `${timestamp}_${safeName}.md`;
    const filepath = join(this.outputDir, filename);

    // Build markdown content
    const lines: string[] = [];
    lines.push(`# Query Results: ${strategyName}\n`);
    lines.push(`**Timestamp:** ${new Date().toISOString()}\n`);

    if (metadata && Object.keys(metadata).length > 0) {
      lines.push("## Metadata\n");
      for (const [key, value] of Object.entries(metadata)) {
        lines.push(`- **${key}:** ${value}`);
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
    } else if (results.length > 0 && "error" in results[0]) {
      lines.push("### Error\n");
      lines.push(`\`\`\`\n${results[0].error}\n\`\`\`\n`);
    } else {
      // Format results as JSON
      for (let i = 0; i < results.length; i++) {
        lines.push(`### Result ${i + 1}\n`);
        lines.push("```json");
        lines.push(JSON.stringify(results[i], null, 2));
        lines.push("```\n");
      }
    }

    // Write to file
    await writeFile(filepath, lines.join("\n"), "utf-8");

    return filepath;
  }

  /**
   * Read query results from markdown file(s).
   *
   * @param filepath - Optional specific file path to read (if undefined, reads all recent files)
   * @param maxCharsPerFile - Maximum characters to read per file (avoids oversized context)
   * @param maxTotalChars - Maximum total characters across all files
   * @returns Markdown content from file(s)
   */
  async readQueryResults(
    filepath?: string,
    maxCharsPerFile: number = 8000,
    maxTotalChars: number = 40000
  ): Promise<string> {
    if (filepath) {
      // Read specific file
      if (!existsSync(filepath)) {
        return `Error: File not found: ${filepath}`;
      }

      let content = await readFile(filepath, "utf-8");
      if (content.length > maxCharsPerFile) {
        content =
          content.substring(0, maxCharsPerFile) +
          "\n\n*[Content truncated for length]*";
      }
      return content;
    } else {
      // Read all markdown files in output directory
      await this.ensureOutputDir();

      let files: string[];
      try {
        files = await readdir(this.outputDir);
      } catch (error) {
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

      // Combine recent files (up to 10), respecting size limits
      const combined: string[] = [];
      let totalChars = 0;

      for (const file of filesWithStats.slice(0, 10)) {
        if (totalChars >= maxTotalChars) {
          combined.push(
            "\n*[Remaining files omitted — size limit reached]*\n"
          );
          break;
        }

        const header = `\n---\n## File: ${file.name}\n---\n`;
        let content = await readFile(file.path, "utf-8");

        if (content.length > maxCharsPerFile) {
          content =
            content.substring(0, maxCharsPerFile) +
            "\n\n*[Content truncated for length]*";
        }

        const remaining = maxTotalChars - totalChars;
        if (content.length > remaining) {
          content =
            content.substring(0, remaining) +
            "\n\n*[Content truncated for length]*";
        }

        combined.push(header + content);
        totalChars += header.length + content.length;
      }

      return combined.join("\n");
    }
  }

  /**
   * List all query result files.
   *
   * @returns List of file information dictionaries
   */
  async listQueryResults(): Promise<FileInfo[]> {
    await this.ensureOutputDir();

    let files: string[];
    try {
      files = await readdir(this.outputDir);
    } catch (error) {
      return [];
    }

    const mdFiles = files.filter((f) => f.endsWith(".md"));

    // Get file stats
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

    // Sort by modification time (most recent first)
    filesInfo.sort((a, b) => b.mtime - a.mtime);

    // Remove mtime from returned objects (used only for sorting)
    return filesInfo.map(({ mtime, ...rest }) => rest);
  }
}

// Global manager instance
let _manager: MarkdownToolsManager | null = null;

/**
 * Get or create global MarkdownToolsManager instance.
 */
function getManager(): MarkdownToolsManager {
  if (_manager === null) {
    _manager = new MarkdownToolsManager();
  }
  return _manager;
}

/**
 * Write query results to a markdown file for later synthesis.
 *
 * Use this tool to store the results of your Neo4j queries in a structured markdown
 * format. The answer synthesizer will read these files to generate the final answer.
 */
export const writeQueryResults = tool(
  async (input): Promise<string> => {
    const manager = getManager();

    // Parse inputs
    let resultsList: QueryResult[];
    try {
      resultsList = JSON.parse(input.results);
    } catch (error) {
      resultsList = [
        {
          error: "Failed to parse results",
          raw: input.results,
        },
      ];
    }

    let metadataDict: { [key: string]: any } = {};
    if (input.metadata) {
      try {
        metadataDict = JSON.parse(input.metadata);
      } catch (error) {
        // Keep empty object on parse failure
      }
    }

    const filepath = await manager.writeQueryResults(
      input.strategyName,
      input.query,
      resultsList,
      metadataDict
    );

    return `Results written to: ${filepath}`;
  },
  {
    name: "write_query_results",
    description:
      "Write query results to a markdown file for later synthesis. Use this tool to store the results of your Neo4j queries in a structured markdown format. The answer synthesizer will read these files to generate the final answer.",
    schema: z.object({
      strategyName: z
        .string()
        .describe(
          'Name describing the query strategy (e.g., "direct_entities", "expanded_graph")'
        ),
      query: z.string().describe("The Cypher query that was executed"),
      results: z
        .string()
        .describe("JSON string of query results from Neo4j"),
      metadata: z
        .string()
        .optional()
        .default("{}")
        .describe('JSON string with additional metadata (default: "{}")'),
    }),
  }
);

/**
 * Read query results from markdown files.
 *
 * Use this tool to read previously stored query results. If no filepath is provided,
 * it will return all recent query results for comprehensive answer synthesis.
 */
export const readQueryResults = tool(
  async (input): Promise<string> => {
    const manager = getManager();
    return await manager.readQueryResults(
      input.filepath || undefined
    );
  },
  {
    name: "read_query_results",
    description:
      "Read query results from markdown files. Use this tool to read previously stored query results. If no filepath is provided, it will return all recent query results for comprehensive answer synthesis.",
    schema: z.object({
      filepath: z
        .string()
        .optional()
        .default("")
        .describe(
          "Optional specific file path to read (empty to read all recent files)"
        ),
    }),
  }
);

/**
 * List all available query result files.
 *
 * Use this tool to see what query result files are available before reading them.
 */
export const listQueryResults = tool(
  async (): Promise<string> => {
    const manager = getManager();
    const files = await manager.listQueryResults();
    return JSON.stringify(files, null, 2);
  },
  {
    name: "list_query_results",
    description:
      "List all available query result files. Use this tool to see what query result files are available before reading them.",
    schema: z.object({}),
  }
);

// Export manager for testing or advanced usage
export { MarkdownToolsManager };
