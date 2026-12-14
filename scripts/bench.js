import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { run } from "../dist/cli.js";

const table = (cols, rows) => ({ cols, rows, total: rows.length, has_more: false });
const symbols = [
  ["demo.send", "mailer.ts", "2-5"],
  ["demo.render", "template.ts", "1-3"],
  ["demo.web.start", "web.ts", "8-10"],
  ["demo.worker.start", "worker.ts", "3-6"],
];
const sources = new Map([
  ["demo.send", "return render(message)"],
  ["demo.render", "return message.text"],
  ["demo.worker.start", "return pollQueue()"],
  ["demo.large", "const first = true;\n" + "processRecord();\n".repeat(900)],
]);

// Keep graph responses stable across machines, index generations and backend releases.
function fixture(tool, args) {
  assert.equal(args.project, "demo");
  switch (tool) {
    case "search_graph": {
      const rows = symbols.filter(([qn]) =>
        args.qn_pattern
          ? new RegExp(args.qn_pattern).test(qn)
          : args.name_pattern
            ? new RegExp(args.name_pattern).test(qn.split(".").at(-1))
            : qn.includes(args.query),
      );
      return table(["qn", "file", "lines"], rows);
    }
    case "get_code_snippet": {
      const qn = args.qualified_name;
      if (qn === "demo.old")
        return { qualified_name: qn, content_verified: false, source: "(source not available)" };
      assert.ok(sources.has(qn), qn);
      return { qualified_name: qn, source: sources.get(qn) };
    }
    case "trace_path": {
      if (args.function_name === "demo.worker.start")
        return { callers: [], callees: [{ qn: "demo.pollQueue" }] };
      assert.equal(args.function_name, "demo.send");
      const callers = [{ qn: "demo.enqueue", test: false }];
      if (String(args.include_tests) === "true") callers.push({ qn: "demo.testSend", test: true });
      return { callers, ...(args.direction === "both" && { callees: [{ qn: "demo.render" }] }) };
    }
    case "query_graph":
      assert.ok(args.query.includes("CALL_REFERENCE") && args.query.includes('"demo.send"'));
      return table(
        ["kind", "symbol", "line"],
        [
          ["CALLS", "demo.enqueue", 7],
          ["CALL_REFERENCE", "demo.register", 11],
        ],
      );
    case "search_code":
      assert.equal(args.pattern, "invalid address");
      return table(["qn", "file", "lines"], [["demo.send", "mailer.ts", "4"]]);
    default:
      assert.fail(tool);
  }
}

const search = ["search_graph", "--query", "send"];
const read = ["get_code_snippet", "--qualified-name", "demo.send"];
const trace = ["trace_path", "--function-name", "demo.send", "--direction", "both", "--depth", "1"];
const context = ["return render(message)", "demo.enqueue", "demo.render"];
const workflows = [
  ["definition", [["find", "send"]], ["demo.send,mailer.ts,2-5"], 0],
  ["source", [["read", "demo.send"]], ["return render(message)"], 1],
  ["context (separate)", [search, read, trace], context, 1],
  ["context", [["context", "send"]], context, 1],
  [
    "references",
    [["refs", "send"]],
    ["CALL_REFERENCE,demo.register,11", "CALLS,demo.enqueue,7"],
    0,
  ],
  ["error text", [["grep", "invalid address"]], ['demo.send,mailer.ts,"4"'], 0],
  ["tests", [["tests", "send"]], ["demo.testSend"], 0],
  [
    "duplicate names",
    [
      ["context", "start"],
      ["context", "demo.worker.start"],
    ],
    ["demo.web.start", "demo.worker.start", "pollQueue()"],
    1,
  ],
  ["stale source", [["read", "demo.old"]], ["may be stale"], 1],
  [
    "large source",
    [["read", "demo.large", "--max-output-tokens", "256"]],
    ["const first", "output_truncated: true"],
    1,
  ],
  [
    "two reads",
    [
      ["read", "demo.send"],
      ["read", "demo.render"],
    ],
    ["return render(message)", "return message.text"],
    2,
  ],
  [
    "multi-read",
    [["read", "demo.send", "demo.render"]],
    ["return render(message)", "return message.text"],
    2,
  ],
  [
    "batch",
    [
      [
        "batch",
        JSON.stringify([
          { tool: "search_graph", query: "send" },
          { tool: "get_code_snippet", qualified_name: "demo.send" },
        ]),
      ],
    ],
    ["demo.send,mailer.ts", "return render(message)"],
    1,
  ],
];

async function measure([task, commands, expected, reads]) {
  let output = "",
    calls = 0,
    snippets = 0;
  const backend = async (argv) => {
    calls++;
    if (argv[0] === "--version") return { status: 0, stderr: "", stdout: "0.13.0" };
    const [, , tool, ...flags] = argv;
    if (tool === "get_code_snippet") snippets++;
    const args =
      flags[0] === "--args-file"
        ? JSON.parse(readFileSync(flags[1], "utf8"))
        : Object.fromEntries(
            Array.from({ length: flags.length / 2 }, (_, i) => [
              flags[2 * i].slice(2).replaceAll("-", "_"),
              flags[2 * i + 1],
            ]),
          );
    return {
      status: 0,
      stderr: "",
      stdout: JSON.stringify({ structuredContent: fixture(tool, args) }),
    };
  };
  const start = performance.now();
  for (const command of commands) {
    await run([...command, "--project", "demo"], {
      version: "bench",
      backend,
      stdout: {
        write: (chunk) => {
          output += chunk;
        },
      },
    });
    assert.ok(!process.exitCode, output);
  }
  const elapsed = performance.now() - start;
  for (const text of expected)
    assert.ok(output.includes(text), task + " missing " + text + "\n" + output);
  assert.equal(snippets, reads, task);
  const bytes = Buffer.byteLength(output);
  if (task === "large source") assert.ok(bytes <= 1024);
  if (task === "tests") assert.ok(!output.includes("demo.enqueue"));
  return {
    task,
    commands: commands.length,
    calls,
    snippets,
    bytes,
    estimatedTokens: Math.ceil(bytes / 4),
    elapsed,
  };
}

const report = [];
for (const workflow of workflows) {
  await measure(workflow);
  const runs = [];
  for (let i = 0; i < 7; i++) runs.push(await measure(workflow));
  const { elapsed, ...metrics } = runs.sort((a, b) => a.elapsed - b.elapsed)[3];
  report.push({ ...metrics, medianMs: Number(elapsed.toFixed(3)) });
}
console.table(report);
