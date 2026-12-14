import { readMany } from "./batch.js";
import type { AxiCliCommand } from "axi-sdk-js";
import { requestTool } from "../request.js";
import { shapeResponse } from "../response.js";
import { operational, validation } from "../errors.js";
import { isObject, type BackendRunner, type JsonObject } from "../shared.js";
import { shellQuote, ToolArgs } from "../tool-args.js";
import { resolveProject } from "./dashboard.js";
import { toolCommand } from "./tool.js";

export const NAVIGATION: Record<string, string> = {
  find: "<query> [--file <glob>]  Find an identifier exactly, then try ranked search (search_graph)",
  grep: "<text>  Search indexed text (search_code)",
  outline: "<file>  List declarations (get_file_outline)",
  read: "<symbol> [symbol ...]  Read source (get_code_snippet)",
  callers: "<symbol>  Trace inbound calls (trace_path)",
  callees: "<symbol>  Trace outbound calls (trace_path)",
  refs: "<symbol>  Locate calls, callback references, usages and mentions",
  impact: "<symbol> [--depth <n>]  Trace potential impact through callers including tests",
  tests: "<symbol> [--depth <n>] [--cursor <token>]  Find test callers in the graph",
  context:
    "<symbol> [--no-source] [--depth <n>] [--include-tests] [--max-output-tokens <n>]  Show source and direct relationships",
};

export function navigationHelp(command: string): string | undefined {
  if (!Object.hasOwn(NAVIGATION, command)) return;
  const notes: Record<string, string> = {
    context:
      "Use a qualified name to disambiguate. Depth defaults to 1. The token hint applies separately to source and trace.",
    refs: "Reports indexed CALLS, CALL_REFERENCE, USAGE and MENTIONS edges. Line numbers come from the edge when available.",
    impact: "Follows inbound calls up to depth 2 by default. This estimates possible effects.",
    tests:
      "Filters each inbound page by the backend test marker. Default depth 3. Empty pages do not establish lack of coverage.",
  };
  return (
    `usage: cbm-axi ${command} ${NAVIGATION[command]}\nPass --project <name> to override automatic selection.\n` +
    (notes[command]
      ? notes[command] + " Pass --max-output-tokens <n> for a backend sizing hint.\n"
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
        if (
          command === "read" &&
          term &&
          !term.startsWith("-") &&
          flags.length &&
          !flags[0].startsWith("-")
        ) {
          const firstFlag = args.findIndex((arg) => arg.startsWith("-"));
          return firstFlag < 0
            ? readMany(args, [], backend)
            : readMany(args.slice(0, firstFlag), args.slice(firstFlag), backend);
        }
        if (!term || term.startsWith("--"))
          validation(`${command} needs a search term, file or symbol`, navigationHelp(command));
        if (!Object.hasOwn(SHORTCUTS, command) && command !== "find")
          return inspectSymbol(command, term, flags, backend);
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

async function inspectSymbol(
  command: string,
  term: string,
  flags: string[],
  backend: BackendRunner,
): Promise<JsonObject> {
  const allowed = ["--project", "--max-output-tokens"];
  if (command !== "refs") allowed.push("--depth");
  if (command === "tests") allowed.push("--cursor");
  const options = new Map<string, string>();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (command === "context" && (flag === "--no-source" || flag === "--include-tests"))
      options.set(flag, "true");
    else if (allowed.includes(flag) && flags[i + 1] && !flags[i + 1].startsWith("--"))
      options.set(flag, flags[++i]);
    else validation(`Unknown or incomplete option: ${flag}`, navigationHelp(command));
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
        `Choose a qualified name with \`cbm-axi ${command} <qn> --project ${shellQuote(project)}\``,
      ],
    };
  const qn = rows[0].qn;
  const budget = options.get("--max-output-tokens");
  if (budget) scope.push("--max-output-tokens", budget);
  const summary = {
    project,
    ...(!!matches.warning && { warning: matches.warning }),
    symbol: rows[0],
  };
  if (command === "refs") {
    const query = `MATCH (a)-[r:CALLS|CALL_REFERENCE|USAGE|MENTIONS]->(b) WHERE b.qualified_name = ${JSON.stringify(qn)} RETURN type(r) AS kind, a.qualified_name AS symbol, a.file_path AS file, r.line AS line`;
    return {
      ...summary,
      references: await toolCommand("query_graph", [...scope, "--query", query], backend),
    };
  }
  const depth =
    options.get("--depth") ?? (command === "context" ? "1" : command === "impact" ? "2" : "3");
  const trace = [
    ...scope,
    "--function-name",
    qn,
    "--direction",
    command === "context" ? "both" : "inbound",
    "--depth",
    depth,
  ];
  if (command !== "context" || options.has("--include-tests"))
    trace.push("--include-tests", "true");
  if (command === "tests")
    return {
      ...summary,
      ...(await testCallers(qn, scope, depth, trace, options.get("--cursor"), backend)),
    };
  const [snippet, relationships] = await Promise.all([
    command === "impact" || options.has("--no-source")
      ? undefined
      : toolCommand("get_code_snippet", [...scope, "--qualified-name", qn], backend),
    toolCommand("trace_path", trace, backend),
  ]);
  return {
    ...summary,
    ...(snippet && { snippet }),
    relationships,
  };
}

// Test markers belong to trace rows. Filtering after paging keeps the backend cursor valid.
async function testCallers(
  qn: string,
  scope: string[],
  depth: string,
  trace: string[],
  cursor: string | undefined,
  backend: BackendRunner,
) {
  const args = ToolArgs.parse("trace_path", trace).with({ cursor });
  const raw = await requestTool("trace_path", args, backend);
  if (!isObject(raw)) operational("Expected a caller trace", "Run `cbm-axi trace_path --help`");
  const { output, continuations } = shapeResponse("trace_path", raw, {});
  const callers = Array.isArray(output.callers) ? output.callers : [];
  const tests = callers.filter(
    (row) => isObject(row) && (row.test === true || row.test === "true"),
  );
  const help = continuations.map(
    ({ changes }) =>
      "Run `" +
      ToolArgs.parse("tests", [qn, ...scope, "--depth", depth])
        .with(changes)
        .command("tests") +
      "` to check the next caller page",
  );
  return {
    tests,
    depth: Number(depth),
    has_more: output.has_more === true,
    ...(!!output.warning && { trace_warning: output.warning }),
    ...(help.length && { help }),
    note: "Only marked tests on this caller page are shown. Other tests may also exercise this symbol.",
  };
}
