import type { AxiCliCommand } from "axi-sdk-js";
import { validation } from "../errors.js";
import { isObject, type BackendRunner, type JsonObject } from "../shared.js";
import { shellQuote, ToolArgs } from "../tool-args.js";
import { resolveProject } from "./dashboard.js";
import { toolCommand } from "./tool.js";

export const NAVIGATION: Record<string, string> = {
  find: "<query> [--file <glob>]  Find an identifier exactly, then try ranked search (search_graph)",
  grep: "<text>  Search indexed text (search_code)",
  outline: "<file>  List declarations (get_file_outline)",
  read: "<symbol>  Read source (get_code_snippet)",
  callers: "<symbol>  Trace inbound calls (trace_path)",
  callees: "<symbol>  Trace outbound calls (trace_path)",
  context:
    "<symbol> [--no-source] [--depth <n>] [--include-tests] [--max-output-tokens <n>]  Show source and direct relationships",
};

export function navigationHelp(command: string): string | undefined {
  if (!Object.hasOwn(NAVIGATION, command)) return;
  return (
    `usage: cbm-axi ${command} ${NAVIGATION[command]}\nPass --project <name> to override automatic selection.\n` +
    (command === "context"
      ? "Use a qualified name to disambiguate. Depth defaults to 1. The token hint applies separately to source and trace.\n"
      : "Additional flags follow the underlying command. Use its --help for options.\n")
  );
}

const SHORTCUTS: Record<string, string[]> = {
  grep: ["search_code", "--pattern"],
  outline: ["get_file_outline", "--file-path"],
  read: ["get_code_snippet", "--qualified-name"],
  callers: ["trace_path", "--function-name", "--direction", "inbound"],
  callees: ["trace_path", "--function-name", "--direction", "outbound"],
};

export function navigationCommands(
  backend: BackendRunner,
): Record<string, AxiCliCommand<undefined>> {
  return Object.fromEntries(
    Object.keys(NAVIGATION).map((command) => [
      command,
      async (args: string[]) => {
        if (args.includes("--help") || args.includes("-h")) return navigationHelp(command)!;
        const [term, ...flags] = args;
        if (!term || term.startsWith("--"))
          validation(`${command} needs a search term, file or symbol`, navigationHelp(command));
        if (command === "context") return context(term, flags, backend);
        if (command === "find") return find(term, flags, backend);
        const [tool, key, ...fixed] = SHORTCUTS[command];
        return toolCommand(tool, [key, term, ...fixed, ...flags], backend);
      },
    ]),
  );
}

function literal(name: string): string {
  return "^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
}

async function find(term: string, flags: string[], backend: BackendRunner) {
  const args = flags.map((flag) => flag.replace(/^--file(?==|$)/, "--file-pattern"));
  const parsed = ToolArgs.parse("find", args);
  if (!/^[A-Za-z_$][\w$]*$/.test(term) || parsed.has("offset"))
    return toolCommand("search_graph", ["--query", term, ...args], backend);
  const inferred = parsed.has("project") ? undefined : await resolveProject(backend);
  const exact = await toolCommand(
    "search_graph",
    ["--name-pattern", literal(term), ...args],
    backend,
    { inferred },
  );
  if (
    isObject(exact) &&
    !exact.has_more &&
    (exact.total === 0 || typeof exact.results === "string")
  )
    return toolCommand("search_graph", ["--query", term, ...args], backend, { inferred });
  return exact;
}

async function context(term: string, flags: string[], backend: BackendRunner): Promise<JsonObject> {
  const options = new Map<string, string>();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--no-source" || flag === "--include-tests") options.set(flag, "true");
    else if (
      ["--project", "--depth", "--max-output-tokens"].includes(flag) &&
      flags[i + 1] &&
      !flags[i + 1].startsWith("--")
    )
      options.set(flag, flags[++i]);
    else validation(`Unknown or incomplete option: ${flag}`, navigationHelp("context"));
  }
  const inferred = options.has("--project") ? undefined : await resolveProject(backend);
  const project = options.get("--project") ?? inferred!.name;
  const scope = ["--project", project];
  const key = term.includes(".") ? "--qn-pattern" : "--name-pattern";
  const matches = (await toolCommand(
    "search_graph",
    [...(inferred ? [] : scope), key, literal(term)],
    backend,
    { inferred },
  )) as JsonObject;
  const rows = matches.results;
  if (!Array.isArray(rows) || !rows.length)
    return {
      ...matches,
      help: [`Try \`cbm-axi find ${shellQuote(term)} --project ${shellQuote(project)}\``],
    };
  if (rows.length !== 1 || matches.has_more || typeof rows[0].qn !== "string")
    return {
      ...matches,
      help: [
        ...(Array.isArray(matches.help) ? matches.help.slice(0, matches.has_more ? 1 : 0) : []),
        `Choose a qualified name with \`cbm-axi context <qn> --project ${shellQuote(project)}\``,
      ],
    };
  const qn = rows[0].qn;
  const budget = options.get("--max-output-tokens");
  if (budget) scope.push("--max-output-tokens", budget);
  const trace = [
    ...scope,
    "--function-name",
    qn,
    "--direction",
    "both",
    "--depth",
    options.get("--depth") ?? "1",
  ];
  if (options.has("--include-tests")) trace.push("--include-tests", "true");
  const [snippet, relationships] = await Promise.all([
    options.has("--no-source")
      ? undefined
      : toolCommand("get_code_snippet", [...scope, "--qualified-name", qn], backend),
    toolCommand("trace_path", trace, backend),
  ]);
  return {
    project,
    ...(!!matches.warning && { warning: matches.warning }),
    symbol: rows[0],
    ...(snippet && { snippet }),
    relationships,
  };
}
