import { BUDGET_HELP } from "../budget.js";
import { AxiError, type AxiCliCommand } from "axi-sdk-js";
import { validation } from "../errors.js";
import { isObject, type BackendRunner, type JsonObject } from "../shared.js";
import { ToolArgs } from "../tool-args.js";
import { resolveProject } from "./dashboard.js";
import { AUTO_PROJECT, toolCommand } from "./tool.js";

export const BATCH_HELP = `usage: cbm-axi batch '<JSON array>' [--project <name>]
${BUDGET_HELP}
Example: cbm-axi batch '[{"tool":"search_graph","query":"run"},{"tool":"get_code_snippet","qualified_name":"run"}]'
Use backend argument names. Per-item projects override --project.
Read-only tools: ${[...AUTO_PROJECT, "list_projects", "compare_graphs"].join(", ")}
Results follow input order. A failed item preserves other answers and exits 1.
`;

interface Query {
  tool: string;
  args: string[];
  symbol?: string;
}

export function batchCommand(backend: BackendRunner): AxiCliCommand<undefined> {
  return async ([input, ...flags]) => {
    if (input === "--help" || input === "-h") return BATCH_HELP;
    if (flags.length && (flags.length !== 2 || flags[0] !== "--project" || !flags[1]))
      validation("Expected --project <name>", BATCH_HELP);
    let entries: unknown;
    try {
      entries = JSON.parse(input);
    } catch {
      validation("Batch requires a JSON array", BATCH_HELP);
    }
    if (!Array.isArray(entries) || !entries.length)
      validation("Batch requires a nonempty array", BATCH_HELP);
    const queries = entries.map((item, index) => {
      if (
        !isObject(item) ||
        typeof item.tool !== "string" ||
        !(
          AUTO_PROJECT.has(item.tool) ||
          item.tool === "list_projects" ||
          item.tool === "compare_graphs"
        )
      )
        validation(`Item ${index + 1} requires a read-only tool`, BATCH_HELP);
      const { tool, ...args } = item;
      if (flags.length && AUTO_PROJECT.has(tool) && !("project" in args)) args.project = flags[1];
      return { tool, args: [JSON.stringify(args)] };
    });
    return runQueries(queries, backend);
  };
}

export async function readMany(terms: string[], flags: string[], backend: BackendRunner) {
  const batch = await runQueries(
    terms.map((symbol) => ({
      symbol,
      tool: "get_code_snippet",
      args: ["--qualified-name", symbol, ...flags],
    })),
    backend,
  );
  // A resolved name identifies each snippet. Keep input labels when a failure or
  // field projection removes that identity.
  const snippets = batch.results.map((entry) => entry.result);
  if (
    !batch.failed &&
    snippets.every((item) => isObject(item) && typeof item.qualified_name === "string")
  )
    return { failed: 0, results: snippets };
  return batch;
}

async function runQueries(queries: Query[], backend: BackendRunner) {
  let discovery: ReturnType<typeof resolveProject> | undefined;
  const results: JsonObject[] = [];
  let next = 0,
    failed = 0;
  // Each query launches a backend process. Keep a fixed number in flight even for large inputs.
  async function worker() {
    while (next < queries.length) {
      const index = next++;
      const { tool, args, symbol } = queries[index];
      const identity = { index: index + 1, tool, ...(symbol && { symbol }) };
      try {
        const needsProject = AUTO_PROJECT.has(tool) && !ToolArgs.parse(tool, args).has("project");
        const inferred = needsProject ? await (discovery ??= resolveProject(backend)) : undefined;
        results[index] = {
          ...identity,
          result: await toolCommand(tool, args, backend, { inferred }),
        };
      } catch (error) {
        if (!(error instanceof AxiError)) throw error;
        failed++;
        results[index] = {
          ...identity,
          error: error.message,
          code: error.code,
          help: error.suggestions,
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queries.length) }, worker));
  if (failed) process.exitCode = 1;
  return { failed, results };
}
