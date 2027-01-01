import { coverageFor, freshness, recordIndex, snapshot } from "../freshness.js";
import { existsSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { requestTool, JSON_FORMAT_TOOLS } from "../request.js";
import { resolveProject, type ProjectRoot } from "./dashboard.js";
import type { AxiCliCommand } from "axi-sdk-js";
import { executeBackend } from "../backend.js";
import { operational, validation } from "../errors.js";
import { shapeResponse } from "../response.js";
import { isObject, type BackendRunner, type JsonObject } from "../shared.js";
import { shellQuote, ToolArgs } from "../tool-args.js";
import { TOOL_GUIDE } from "./guide.js";

export const TOOL_NAMES = [
  "check_index_coverage",
  "compare_graphs",
  "delete_project",
  "detect_changes",
  "get_architecture",
  "get_code_snippet",
  "get_file_outline",
  "get_graph_schema",
  "index_repository",
  "index_status",
  "ingest_traces",
  "list_projects",
  "manage_adr",
  "query_graph",
  "search_code",
  "search_graph",
  "trace_path",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export const TOOLS = new Set<string>(TOOL_NAMES);

export const AUTO_PROJECT = new Set([
  "search_graph",
  "search_code",
  "get_code_snippet",
  "get_file_outline",
  "trace_path",
  "index_status",
  "get_graph_schema",
  "get_architecture",
  "detect_changes",
  "check_index_coverage",
  "query_graph",
]);
const SEARCH_GRAPH_LIMIT = 20;

// Commands that usually follow a non-empty result. `{project}` is filled in; `<...>`
// placeholders are values the agent picks from the returned rows.
const NEXT_STEPS: Record<string, Array<[command: string, purpose: string]>> = {
  search_graph: [
    ["get_code_snippet --project {project} --qualified-name <qn>", "for source"],
    ["trace_path --project {project} --function-name <name>", "for callers and callees"],
  ],
  search_code: [["get_code_snippet --project {project} --qualified-name <qn>", "for source"]],
  get_file_outline: [["get_code_snippet --project {project} --qualified-name <qn>", "for source"]],
  index_repository: [
    ['search_graph --project {project} --query "<terms>"', "to find symbols"],
    ["get_architecture --project {project}", "for the project overview"],
  ],
};

export function createToolCommands(
  backend: BackendRunner,
): Record<string, AxiCliCommand<undefined>> {
  return Object.fromEntries(
    TOOL_NAMES.map((tool) => [tool, async (args: string[]) => toolCommand(tool, args, backend)]),
  );
}

export function createForwardToolCommand(backend: BackendRunner): AxiCliCommand<undefined> {
  return async (args) => {
    const [tool, ...toolArgs] = args;
    if (!tool) validation("tool requires a tool name", "Run `cbm-axi tool <name> [flags]`");
    return toolCommand(tool, toolArgs, backend, { allowUnknown: true });
  };
}

export async function toolCommand(
  tool: string,
  args: string[],
  backend: BackendRunner,
  options: { allowUnknown?: boolean; inferred?: ProjectRoot } = {},
): Promise<string | JsonObject> {
  if (!options.allowUnknown && !TOOLS.has(tool))
    validation(`unknown MCP tool: ${tool}`, "Run `cbm-axi --help`");
  const parsed = outputFlags(args);
  if (parsed.help) return toolHelp(tool, backend);
  let toolArgs = ToolArgs.parse(tool, parsed.toolArgs);
  const inferred =
    AUTO_PROJECT.has(tool) && !toolArgs.has("project")
      ? (options.inferred ?? (await resolveProject(backend)))
      : undefined;
  if (inferred) toolArgs = toolArgs.with({ project: inferred.name });
  if (tool === "search_graph" && !toolArgs.has("limit"))
    toolArgs = toolArgs.with({ limit: SEARCH_GRAPH_LIMIT });
  const before =
    tool === "index_repository" && !toolArgs.has("status")
      ? snapshot(toolArgs.get("repo_path"))
      : undefined;
  const value = await requestTool(tool, toolArgs, backend);
  if (value === undefined || value === null)
    operational("backend returned no result", `Run \`cbm-axi ${tool} --help\``);

  // index_repository derives the project name itself and reports it in the response.
  const argProject = toolArgs.get("project");
  const project =
    typeof argProject === "string"
      ? argProject
      : isObject(value) && typeof value.project === "string"
        ? value.project
        : undefined;
  if (project && isObject(value)) {
    if (tool === "index_repository" && value.status === "indexed")
      await recordIndex(project, before, backend);
    if (tool === "index_status")
      Object.assign(
        value,
        freshness(project, value.root_path ?? inferred?.root, await coverageFor(project, backend)),
      );
  }
  const shaped = shapeResponse(tool, value, {
    fields: parsed.fields,
    full: parsed.full,
    scope: typeof project === "string" ? `project ${project}` : undefined,
  });
  // Only a resolved project gives us a trusted base for repo-relative paths.
  if (
    inferred &&
    (tool === "search_graph" || tool === "search_code") &&
    Array.isArray(shaped.output.results)
  ) {
    const missing = shaped.output.results.find((row) => {
      if (!isObject(row) || typeof row.file !== "string") return false;
      const path = resolve(inferred.root, row.file);
      const local = relative(inferred.root, path);
      return (
        local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local) && !existsSync(path)
      );
    });
    if (missing)
      shaped.output.warning = `Index may be stale. Indexed path unavailable: ${missing.file}`;
  }
  const fieldsFlag = parsed.fields ? ` --fields ${parsed.fields.join(",")}` : "";
  const help: string[] = [];
  if (shaped.truncated)
    help.push(`Run \`${toolArgs.command(tool)}${fieldsFlag} --full\` for complete text`);
  for (const { label, changes } of shaped.continuations) {
    const next = toolArgs.with(changes);
    // A continuation that would repeat the current request (e.g. limit already at max) is no help.
    if (next.command(tool) === toolArgs.command(tool)) continue;
    help.push(`Run \`${next.command(tool)}${fieldsFlag}\` for more ${label}`);
  }
  if (shaped.output.warning && project)
    help.push(
      `Run \`cbm-axi index_status --project ${shellQuote(project)}\` to check index coverage`,
    );
  if (shaped.empty) {
    const pattern = toolArgs.get("pattern");
    if (
      tool === "search_code" &&
      project &&
      typeof pattern === "string" &&
      /^[a-zA-Z_]\w*$/.test(pattern)
    )
      help.push(
        `Try \`cbm-axi search_graph --project ${shellQuote(project)} --query ${pattern}\` for symbols`,
      );
    else if (!shaped.output.warning) help.push(`Run \`cbm-axi ${tool} --help\` for filters`);
  } else if (isObject(value) && typeof value.state === "string") {
    // Only async starts and status checks report a job state. Until the job succeeds the
    // graph is unchanged, so poll instead of suggesting searches.
    if (typeof value.poll === "string") {
      const poll = toolArgs.with({ async: undefined, status: true }).command(tool);
      help.push(`Run \`${poll}${fieldsFlag}\` until state is succeeded, failed, or cancelled`);
      // Upstream's poll text describes MCP arguments; the help line above is the cbm-axi form.
      if (!parsed.full) delete shaped.output.poll;
    } else if (value.state === "succeeded") help.push(...nextSteps(tool, project));
  } else help.push(...nextSteps(tool, project, shaped.output));
  if (help.length > 0) shaped.output.help = help;
  return shaped.output;
}

function nextSteps(tool: string, project: string | undefined, output: JsonObject = {}): string[] {
  const rows = output.results;
  const row =
    Array.isArray(rows) &&
    rows.length === 1 &&
    !output.has_more &&
    !output.offset &&
    !output.result_offset
      ? rows[0]
      : undefined;
  const qn = isObject(row) && typeof row.qn === "string" ? row.qn : undefined;
  return (NEXT_STEPS[tool] ?? []).map(([command, purpose]) => {
    const scoped = command.replace(/\{project\}|<qn>|<name>/g, (token) =>
      token === "{project}"
        ? project
          ? shellQuote(project)
          : "<project>"
        : qn
          ? shellQuote(qn)
          : token,
    );
    return `Run \`cbm-axi ${scoped}\` ${purpose}`;
  });
}

async function toolHelp(tool: string, backend: BackendRunner): Promise<string> {
  const result = await executeBackend(backend, ["cli", tool, "--help"], true);
  const text = (result.stdout.trim() || result.stderr.trim()).replace(/^.*?(?=Usage:)/s, "");
  if (!text) operational("backend returned no help", `Run \`cbm-axi ${tool}\``);
  const lines = text
    .split("\n")
    // cbm-axi owns the output format and always passes flags, so the backend would ignore stdin.
    .filter((line) => !line.includes("echo '<json>' |"))
    .filter((line) => !(JSON_FORMAT_TOOLS[tool] === true && /^\s*--format\b/.test(line)))
    .map((line) =>
      AUTO_PROJECT.has(tool) && /^\s*--project\b/.test(line)
        ? line.replace("[required]", "[default: closest unique indexed root]")
        : line,
    )
    .filter((line) => !/^\s*--fields\b/.test(line))
    .map((line) =>
      tool === "search_graph" && /^\s*--limit\b/.test(line)
        ? line.replace(/\[default: \d+\]/, `[default: ${SEARCH_GRAPH_LIMIT}]`)
        : line,
    )
    .map((line) => line.replace("codebase-memory-mcp cli ", "cbm-axi "));
  const guide = TOOLS.has(tool) ? TOOL_GUIDE[tool as ToolName] : undefined;
  const notes = guide?.notes ?? [];
  return [
    ...(guide ? [guide.summary, ""] : []),
    ...lines,
    "",
    "cbm-axi flags:",
    "  --fields <a,b>  Keep only these fields (dotted paths) of the main result rows",
    "  --full  Show the complete response and untruncated text",
    ...(notes.length > 0 ? ["", "Notes:", ...notes.map((note) => `  ${note}`)] : []),
    "",
  ].join("\n");
}

function outputFlags(args: string[]): {
  toolArgs: string[];
  fields?: string[];
  full: boolean;
  help: boolean;
} {
  const toolArgs: string[] = [];
  let fields: string[] | undefined;
  let full = false;
  let help = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--full") full = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--fields") {
      const value = args[++index];
      if (value === undefined) validation("--fields requires a value");
      fields = splitFields(value);
    } else if (arg.startsWith("--fields=")) fields = splitFields(arg.slice(9));
    else toolArgs.push(arg);
  }
  return { toolArgs, fields, full, help };
}

function splitFields(value: string): string[] {
  return value
    .split(",")
    .map((field) => field.trim())
    .filter(Boolean);
}
