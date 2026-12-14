import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeBackendResult, executeBackend } from "./backend.js";
import { validation } from "./errors.js";
import type { BackendRunner } from "./shared.js";
import type { ToolArgs } from "./tool-args.js";

// These tools default to upstream's `tree` text layout; cbm-axi needs JSON to render TOON.
// The backend rejects `format` on every other tool.
export const JSON_FORMAT_TOOLS: Record<string, true> = {
  check_index_coverage: true,
  detect_changes: true,
  get_architecture: true,
  get_code_snippet: true,
  get_file_outline: true,
  get_graph_schema: true,
  index_status: true,
  list_projects: true,
  manage_adr: true,
  query_graph: true,
  search_code: true,
  search_graph: true,
  trace_path: true,
};

export async function requestTool(
  tool: string,
  args: ToolArgs,
  backend: BackendRunner,
): Promise<unknown> {
  let request = args;
  if (JSON_FORMAT_TOOLS[tool] === true) {
    if (args.has("format"))
      validation(
        "--format is managed by cbm-axi",
        `Remove --format; cbm-axi always renders TOON. Run \`cbm-axi ${tool} --help\``,
      );
    request = args.with({ format: "json" });
  }
  const inline = request.inlineJson();
  if (inline === undefined) {
    const result = await executeBackend(backend, ["cli", "--json", tool, ...request.backendArgs()]);
    return decodeBackendResult(result, tool);
  }
  const directory = await mkdtemp(join(tmpdir(), "cbm-axi-"));
  try {
    const file = join(directory, "args.json");
    // Arguments can carry trace data or ADR text, so only the current user may read them.
    await writeFile(file, inline, { mode: 0o600 });
    const result = await executeBackend(backend, ["cli", "--json", tool, "--args-file", file]);
    return decodeBackendResult(result, tool);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
