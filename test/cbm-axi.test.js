import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { requireBackendVersion } from "../dist/backend.js";
import { run } from "../dist/cli.js";
import { currentProjects } from "../dist/commands/dashboard.js";
import { serializeToolArgs } from "../dist/tool-args.js";

function capture() {
  let output = "";
  return {
    stdout: { write: (chunk) => (output += chunk) },
    output: () => output,
  };
}

function backend(handler) {
  return async (args, signal) => {
    if (args[0] === "--version")
      return { status: 0, stderr: "", stdout: "codebase-memory-mcp 0.12.0\n" };
    return { status: 0, stderr: "", ...handler(args, signal) };
  };
}

function structured(value, isError = false) {
  return JSON.stringify({
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError,
  });
}

async function runWith(argv, handler) {
  const io = capture();
  await run(argv, { version: "0.8.0", stdout: io.stdout, backend: backend(handler) });
  return io.output();
}

test.afterEach(() => {
  process.exitCode = undefined;
});

test("preserves upstream flags and normalizes Windows paths", () => {
  assert.deepEqual(
    serializeToolArgs([
      "--repo-path",
      String.raw`C:\Users\niko\repo`,
      "--depth",
      "2",
      "--semantic-query",
      '["send"]',
    ]),
    ["--repo-path", "C:/Users/niko/repo", "--depth", "2", "--semantic-query", '["send"]'],
  );
});

test("requires codebase-memory-mcp 0.12.0 or newer", async () => {
  const calls = [];
  const compatible = requireBackendVersion(async (args) => {
    calls.push(args);
    return { status: 0, stderr: "", stdout: "codebase-memory-mcp 0.12.0\n" };
  });
  await compatible(["cli", "--json", "list_projects"]);
  assert.deepEqual(calls, [["--version"], ["cli", "--json", "list_projects"]]);

  for (const version of ["0.11.0", "v0.12.0-rc.1", "not a version"]) {
    const unsupported = requireBackendVersion(async () => ({
      status: 0,
      stderr: "",
      stdout: `codebase-memory-mcp ${version}\n`,
    }));
    await assert.rejects(unsupported(["cli", "--json", "list_projects"]), /0\.12\.0 or newer/);
  }

  // The upgrade hint must survive the tool command's own backend error handling.
  const io = capture();
  await run(["list_projects"], {
    version: "0.8.0",
    stdout: io.stdout,
    backend: async () => ({ status: 0, stderr: "", stdout: "codebase-memory-mcp 0.11.0\n" }),
  });
  assert.match(io.output(), /Upgrade `codebase-memory-mcp` to version 0\.12\.0 or newer/);
});

test("selects every project on the closest indexed root", () => {
  assert.deepEqual(
    currentProjects(
      [
        { name: "parent", root_path: "/repo" },
        { name: "child", root_path: "/repo/packages/child" },
        { name: "child-renamed", root_path: "/repo/packages/child" },
      ],
      "/repo/packages/child/src",
    ).map((project) => project.name),
    ["child", "child-renamed"],
  );
});

test("requests JSON and renders upstream tables as TOON rows with a next-page command", async () => {
  const output = await runWith(["search_graph", "--project", "demo"], (args) => {
    assert.deepEqual(args, [
      "cli",
      "--json",
      "search_graph",
      "--project",
      "demo",
      "--limit",
      "20",
      "--format",
      "json",
    ]);
    return {
      stdout: structured({
        cols: ["qn", "label", "file"],
        rows: [["demo.Search", "Function", "main.ts"]],
        total: 21,
        has_more: true,
        next_offset: 20,
      }),
    };
  });
  assert.match(output, /results\[1\]\{qn,label,file\}:\n {2}demo\.Search,Function,main\.ts/);
  assert.match(
    output,
    /cbm-axi search_graph --project demo --limit 20 --offset 20` for more results/,
  );
  assert.doesNotMatch(output, /next_offset/);
});

test("drops restated upstream bookkeeping but keeps inexact totals", async () => {
  const output = await runWith(["search_graph", "--project", "demo", "--query", "x"], () => ({
    stdout: structured({
      cols: ["qn", "rank"],
      rows: [["demo.X", -13.026651451184177]],
      total: 1,
      total_relation: "eq",
      semantic_total_relation: "gte",
      offset: 0,
      returned: 1,
      count: 1,
      has_more: false,
      truncated: false,
      elapsed_ms: 12,
    }),
  }));
  assert.match(output, /demo\.X,-13\.03\n/);
  assert.match(output, /semantic_total_relation: gte/);
  assert.doesNotMatch(output, /total_relation: eq|count:|offset:|truncated|elapsed_ms/);
});

test("suggests the usual next command after results but not after an empty search", async () => {
  const found = await runWith(["search_graph", "--project", "demo", "--query", "x"], () => ({
    stdout: structured({ cols: ["qn"], rows: [["demo.X"]], has_more: false }),
  }));
  assert.match(
    found,
    /cbm-axi get_code_snippet --project demo --qualified-name demo\.X` for source/,
  );

  const empty = await runWith(["search_graph", "--project", "demo", "--query", "x"], () => ({
    stdout: structured({ cols: ["qn"], rows: [], has_more: false }),
  }));
  assert.doesNotMatch(empty, /get_code_snippet/);
});

test("rebuilds qualified names in grouped rows and replaces the previous cursor", async () => {
  const output = await runWith(
    ["trace_path", "--project", "demo", "--function-name", "run", "--cursor", "old"],
    () => ({
      stdout: structured({
        callers: {
          qn_rule: 'qn = qn_prefix == "" ? name : qn_prefix + "." + name',
          cols: ["name", "hop"],
          groups: [
            { qn_prefix: "demo.cli", rows: [["main", 1]] },
            { qn_prefix: "", rows: [["root", 2]] },
          ],
        },
        has_more: true,
        next_cursor: "c1.next",
      }),
    }),
  );
  assert.match(output, /callers\[2\]\{qn,hop\}:\n {2}demo\.cli\.main,1\n {2}root,2/);
  assert.match(output, /--function-name run --cursor c1\.next` for more trace rows/);
  assert.doesNotMatch(output, /old/);
});

test("edits raw JSON arguments in place and sends them through an args file", async () => {
  let argsFile;
  const output = await runWith(["search_graph", '{"project":"demo","query":"x"}'], (args) => {
    // Upstream deprecated positional raw JSON, so it must arrive as --args-file.
    assert.deepEqual(args.slice(0, 4), ["cli", "--json", "search_graph", "--args-file"]);
    argsFile = args[4];
    assert.equal(
      readFileSync(argsFile, "utf8"),
      '{"project":"demo","query":"x","limit":20,"format":"json"}',
    );
    return {
      stdout: structured({ cols: ["qn"], rows: [["demo.X"]], has_more: true, next_offset: 20 }),
    };
  });
  assert.equal(existsSync(argsFile), false);
  assert.match(
    output,
    /'\{\\"project\\":\\"demo\\",\\"query\\":\\"x\\",\\"limit\\":20,\\"offset\\":20\}'/,
  );
});

test("reports a backend crash instead of suggesting the backend is missing", async () => {
  const output = await runWith(["list_projects"], () => ({
    status: 1,
    stdout: "",
    signal: "SIGSEGV",
  }));
  assert.equal(process.exitCode, 1);
  assert.match(output, /codebase-memory-mcp crashed \(SIGSEGV\)/);
  assert.match(output, /codebase-memory-mcp --version/);
  assert.doesNotMatch(output, /ensure it is on `PATH`/);
});

test("continues detect_changes seeds by their own cursor", async () => {
  const output = await runWith(
    ["detect_changes", "--project", "demo", "--seeds", "list", "--seed-limit", "1"],
    () => ({
      stdout: structured({
        seeds: [{ qn: "demo.a", seed_reason: "hunk" }],
        seed_has_more: true,
        seed_next_offset: 1,
        seed_next_cursor: "s1.next",
        impacted: [],
        impacted_has_more: false,
      }),
    }),
  );
  assert.match(output, /--seed-limit 1 --seed-cursor s1\.next` for more seeds/);
  assert.doesNotMatch(output, /seed_next/);
});

test("polls a running index job instead of suggesting searches", async () => {
  const running = await runWith(
    ["index_repository", "--repo-path", "/repo", "--async", "true"],
    () => ({
      stdout: structured({
        project: "repo",
        state: "queued",
        async: true,
        poll: "call index_repository with the same repo_path and status: true",
      }),
    }),
  );
  assert.match(
    running,
    /Run `cbm-axi index_repository --repo-path \/repo --status true` until state is succeeded/,
  );
  assert.doesNotMatch(running, /search_graph|poll:/);

  const idle = await runWith(
    ["index_repository", "--repo-path", "/repo", "--status", "true"],
    () => ({
      stdout: structured({ project: "repo", state: "idle" }),
    }),
  );
  assert.doesNotMatch(idle, /help/);

  const done = await runWith(
    ["index_repository", "--repo-path", "/repo", "--status", "true"],
    () => ({
      stdout: structured({ project: "repo", state: "succeeded" }),
    }),
  );
  assert.match(done, /search_graph --project repo/);
});

test("rejects --format because cbm-axi owns the output format", async () => {
  const output = await runWith(["search_graph", "--project", "demo", "--format", "tree"], () =>
    assert.fail("backend must not be called"),
  );
  assert.equal(process.exitCode, 2);
  assert.match(output, /--format is managed by cbm-axi/);
});

test("reports backend usage failures as validation errors with cbm-axi help", async () => {
  const unknownFlag = await runWith(["search_graph", "--project", "demo", "--bogus", "1"], () => ({
    status: 1,
    stdout: "",
    stderr:
      "error: unknown flag --bogus for this tool — run 'cli search_graph --help' for the supported flags\n",
  }));
  assert.equal(process.exitCode, 2);
  assert.match(unknownFlag, /unknown flag --bogus/);
  assert.match(unknownFlag, /Run `cbm-axi search_graph --help`/);

  process.exitCode = undefined;
  const missing = await runWith(["index_status", "--project", ""], () => ({
    status: 1,
    stdout: structured(
      { error: "missing required argument: project", hint: 'Pass {"project":"<name>"}' },
      true,
    ),
  }));
  assert.equal(process.exitCode, 2);
  assert.match(missing, /VALIDATION_ERROR/);
  assert.match(missing, /Run `cbm-axi index_status --help`/);
});

test("maps backend errors to operational failures", async () => {
  const output = await runWith(["index_status", "--project", "missing"], () => ({
    status: 1,
    stdout: structured({ error: "project not found", hint: "Run list_projects first" }, true),
  }));
  assert.equal(process.exitCode, 1);
  assert.match(output, /project not found/);
  assert.match(output, /Run list_projects first/);
});

test("treats deleting an absent project as success", async () => {
  const output = await runWith(["delete_project", "--project", "gone"], () => ({
    status: 1,
    stdout: structured({ project: "gone", status: "not_found" }, true),
  }));
  assert.equal(process.exitCode, undefined);
  assert.match(output, /already absent \(no-op\)/);
});

test("keeps upstream-bounded snippet source whole and continues it by line", async () => {
  const source = "x".repeat(1500);
  const output = await runWith(
    ["get_code_snippet", "--project", "demo", "--qualified-name", "Run"],
    () => ({
      stdout: structured({ name: "Run", source, source_truncated: true, next_start_line: 41 }),
    }),
  );
  assert.ok(output.includes(source));
  assert.doesNotMatch(output, /--full/);
  assert.match(output, /--qualified-name Run --start-line 41` for more source/);
});

test("previews other long text and offers --full", async () => {
  const output = await runWith(["manage_adr", "--project", "demo", "--mode", "get"], () => ({
    stdout: structured({ content: "y".repeat(1001) }),
  }));
  assert.match(output, /truncated, 1001 chars total/);
  assert.match(output, /cbm-axi manage_adr --project demo --mode get --full/);
});

test("states empty results with their project scope", async () => {
  const output = await runWith(["search_graph", "--project", "demo", "--query", "none"], () => ({
    stdout: structured({ cols: ["qn"], rows: [], total: 0, has_more: false }),
  }));
  assert.match(output, /results: 0 found in project demo/);
  assert.match(output, /cbm-axi search_graph --help/);
});

test("adapts backend tool help to cbm-axi usage", async () => {
  const output = await runWith(["search_graph", "--help"], (args) => {
    assert.deepEqual(args, ["cli", "search_graph", "--help"]);
    return {
      stdout: [
        "prefix",
        "Usage:",
        "  codebase-memory-mcp cli search_graph --flag value",
        "  echo '<json>' | codebase-memory-mcp cli search_graph",
        "Flags:",
        "  --project <string> [required]",
        "  --format <tree|json> [default: tree]",
        "",
      ].join("\n"),
    };
  });
  assert.match(output, /\nUsage:\n {2}cbm-axi search_graph --flag value\nFlags:\n {2}--project/);
  assert.doesNotMatch(output, /echo|--format|codebase-memory-mcp cli/);
  assert.match(output, /cbm-axi flags:\n {2}--fields/);
});

test("forwards future tools through the tool command without a format flag", async () => {
  const output = await runWith(["tool", "future_tool", "--value", "ok"], (args) => {
    assert.deepEqual(args, ["cli", "--json", "future_tool", "--value", "ok"]);
    return { stdout: structured({ status: "ok" }) };
  });
  assert.match(output, /status: ok/);
});

function dashboardBackend(projectPages, statuses, generations) {
  return (args) => {
    const project = args[args.indexOf("--project") + 1];
    if (args[2] === "list_projects") {
      const offset = Number(args[args.indexOf("--offset") + 1]);
      return { stdout: structured(projectPages[offset === 0 ? 0 : 1]) };
    }
    if (args[2] === "index_status") return { stdout: structured(statuses[project]) };
    if (args[2] === "check_index_coverage") {
      if (generations[project] === undefined)
        return { status: 1, stdout: structured({ error: "coverage unavailable" }, true) };
      return { stdout: structured({ metadata: { generation: generations[project] } }) };
    }
    assert.fail(`unexpected backend call: ${args.join(" ")}`);
  };
}

test("dashboard finds the current project beyond the first project page", async () => {
  const output = await runWith(
    [],
    dashboardBackend(
      [
        {
          projects: [{ name: "other", root_path: "/elsewhere" }],
          has_more: true,
          next_offset: 500,
        },
        { projects: [{ name: "here", root_path: process.cwd() }], has_more: false },
      ],
      { here: { status: "ready", nodes: 3, edges: 2, not_indexed: { files_count: 0 } } },
      { here: "2026-09-26T19:54:45Z" },
    ),
  );
  assert.match(
    output,
    /project: here\nstatus: ready\nnodes: 3\nedges: 2\nfreshness: unknown\nhelp/,
  );
  assert.doesNotMatch(output, /not_indexed|rebuild/);
});

test("dashboard prefers the newest project on a shared root and lists the others", async () => {
  const root = process.cwd();
  const output = await runWith(
    [],
    dashboardBackend(
      [
        {
          projects: [
            { name: "old", root_path: root },
            { name: "new", root_path: root },
          ],
          has_more: false,
        },
      ],
      {
        old: { status: "ready", indexed_at: "2026-07-10T14:58:39Z" },
        new: { status: "ready", indexed_at: "2026-09-26T19:54:45Z" },
      },
      { old: "", new: "2026-09-26T19:54:45Z" },
    ),
  );
  assert.match(output, /project: new\n/);
  assert.match(output, /also_indexed_here\[1\]: old/);
  assert.doesNotMatch(output, /rebuild/);
});

test("dashboard flags an index built before generation tracking and offers a rebuild", async () => {
  const output = await runWith(
    [],
    dashboardBackend(
      [{ projects: [{ name: "legacy", root_path: process.cwd() }], has_more: false }],
      { legacy: { status: "ready" } },
      { legacy: "" },
    ),
  );
  assert.match(output, /index: built before generation tracking/);
  assert.match(
    output,
    /help\[4\]: Run `cbm-axi index_repository --repo-path \S+ --name legacy` to rebuild/,
  );
});

test("dashboard still renders when the coverage probe fails", async () => {
  const output = await runWith(
    [],
    dashboardBackend(
      [{ projects: [{ name: "here", root_path: process.cwd() }], has_more: false }],
      { here: { status: "ready" } },
      {},
    ),
  );
  assert.equal(process.exitCode, undefined);
  assert.match(output, /project: here\nstatus: ready/);
});

test("reports a missing MCP binary even when XDG_RUNTIME_DIR is not a directory", () => {
  const result = spawnSync(process.execPath, ["dist/bin/cbm-axi.js", "list_projects"], {
    encoding: "utf8",
    env: { ...process.env, PATH: "", CBM_RUNTIME_DIR: "", XDG_RUNTIME_DIR: process.execPath },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /codebase-memory-mcp failed to start/);
  assert.match(result.stdout, /Install `codebase-memory-mcp` globally/);
});

test("installs SDK hooks through setup hooks", async () => {
  const io = capture();
  let options;
  await run(["setup", "hooks"], {
    version: "0.3.0",
    stdout: io.stdout,
    installHooks: (value) => (options = value),
  });
  assert.equal(options.marker, "cbm-axi");
  assert.deepEqual(options.binaryNames, ["cbm-axi"]);
  assert.match(io.output(), /hooks installed or already up to date/);
});

test("warns about unavailable source and uncertain caller counts", async () => {
  const snippet = await runWith(
    ["get_code_snippet", "--project", "demo", "--qualified-name", "run"],
    () => ({
      stdout: structured({
        source: "(source not available)",
        content_verified: false,
        store_generation: "legacy",
      }),
    }),
  );
  assert.match(snippet, /warning: .*stale/);
  assert.match(snippet, /index_status --project demo/);
  const trace = await runWith(
    ["trace_path", "--project", "demo", "--function-name", "run"],
    () => ({
      stdout: structured({ callers: [], callers_total: 0, callers_total_relation: "unknown" }),
    }),
  );
  assert.doesNotMatch(trace, /0 found/);
  assert.match(trace, /unknown/);
  assert.match(trace, /index_status --project demo/);
});

test("reports invalid projections and effective search flags", async () => {
  const output = await runWith(
    ["search_graph", "--project", "demo", "--fields", "path,name"],
    () => ({ stdout: structured({ cols: ["qn", "file"], rows: [["demo.run", "run.ts"]] }) }),
  );
  assert.equal(process.exitCode, 2);
  assert.match(output, /Available fields.*qn,file/);
  const help = await runWith(["search_graph", "--help"], () => ({
    stdout: "Usage:\n  --fields <array>\n  --limit <integer> [default: 50]",
  }));
  assert.equal(help.match(/--fields/g).length, 1);
  assert.match(help, /--limit <integer> \[default: 20\]/);
});

test("gives runtime settings failures a relevant recovery hint", async () => {
  const output = await runWith(["list_projects"], () => ({
    stdout: "",
    status: 1,
    stderr: "could not load saved runtime settings",
  }));
  assert.doesNotMatch(output, /Install/);
  assert.match(output, /BACKEND_CONFIG/);
});

test("compacts empty text searches while retaining full diagnostics on request", async () => {
  const handler = () => ({
    stdout: structured({
      results: [],
      raw_matches: [],
      raw_match_count: 0,
      total_grep_matches: 0,
      has_more: false,
    }),
  });
  const args = ["search_code", "--project", "demo", "--pattern", "xyz"];
  const output = await runWith(args, handler);
  assert.doesNotMatch(output, /raw_matches|total_grep_matches|has_more/);
  assert.match(output, /search_graph --project demo --query xyz/);
  assert.match(await runWith([...args, "--full"], handler), /raw_matches/);
});

test("infers one project, scopes pagination and flags missing indexed files", async () => {
  const output = await runWith(["search_graph", "--query", "run"], (args) => {
    if (args[2] === "list_projects")
      return { stdout: structured({ projects: [{ name: "here", root_path: process.cwd() }] }) };
    assert.equal(args[args.indexOf("--project") + 1], "here");
    return {
      stdout: structured({
        cols: ["qn", "file"],
        rows: [["demo.run", "no-such-source.go"]],
        has_more: true,
        next_offset: 1,
      }),
    };
  });
  assert.match(output, /warning: .*stale/);
  assert.match(output, /--project here .*--offset 1/);
  assert.match(output, /--qualified-name <qn>/);
});
test("requires a choice for multiple indexes and suggests indexing an unknown directory", async () => {
  for (const names of [[], ["one", "two"]]) {
    const output = await runWith(["search_code", "--pattern", "x"], (args) => {
      assert.equal(args[2], "list_projects");
      return {
        stdout: structured({ projects: names.map((name) => ({ name, root_path: process.cwd() })) }),
      };
    });
    assert.equal(process.exitCode, 2);
    assert.match(output, names.length ? /one, two/ : /index_repository --repo-path/);
  }
});
test("never infers projects for writes or generic tools", async () => {
  for (const command of [
    ["delete_project"],
    ["manage_adr", "--mode", "update"],
    ["tool", "future"],
  ]) {
    const calls = [];
    await runWith(command, (args) => {
      calls.push(args[2]);
      return { stdout: structured({ ok: true }) };
    });
    assert.deepEqual(calls, [command.at(0) === "tool" ? "future" : command[0]]);
  }
});
test("quotes symbol names with apostrophes and shell expansions in suggestions", async () => {
  const output = await runWith(["search_graph", "--project", "demo"], () => ({
    stdout: structured({ cols: ["qn"], rows: [["demo.it's$here"]] }),
  }));
  assert.ok(output.includes("--qualified-name 'demo.it'\\\\''s$here'"), output);
});

test("short navigation commands delegate with explicit scope and direction", async () => {
  for (const [command, tool, flag, direction] of [
    ["grep", "search_code", "--pattern"],
    ["read", "get_code_snippet", "--qualified-name"],
    ["outline", "get_file_outline", "--file-path"],
    ["callers", "trace_path", "--function-name", "inbound"],
    ["callees", "trace_path", "--function-name", "outbound"],
  ]) {
    const calls = [];
    await runWith([command, "run", "--project", "demo"], (args) => {
      calls.push(args);
      return { stdout: structured({ ok: true }) };
    });
    assert.equal(calls.length, 1);
    const args = calls[0];
    assert.equal(args[2], tool);
    assert.equal(args[args.indexOf(flag) + 1], "run");
    if (direction) assert.equal(args[args.indexOf("--direction") + 1], direction);
    assert.match(
      await runWith(["help", command], () => assert.fail()),
      new RegExp("cbm-axi " + command),
    );
  }
});
test("find tries an exact identifier before ranked search and preserves the file filter", async () => {
  const calls = [];
  const output = await runWith(["find", "run$", "--project", "demo", "--file", "src"], (args) => {
    calls.push(args);
    return { stdout: structured({ cols: ["qn"], rows: calls.length === 1 ? [] : [["demo.run"]] }) };
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes("^run\\$$"));
  assert.ok(calls[1].includes("--query"));
  assert.ok(calls.every((args) => args.includes("--file-pattern")));
  assert.match(output, /demo.run/);
});
test("context selects a unique qualified name, includes source and traces direct relationships", async () => {
  const calls = [];
  const output = await runWith(["context", "run", "--include-tests"], (args) => {
    calls.push(args);
    if (args[2] === "list_projects")
      return { stdout: structured({ projects: [{ name: "demo", root_path: process.cwd() }] }) };
    if (args[2] === "search_graph")
      return { stdout: structured({ cols: ["qn"], rows: [["demo.run"]] }) };
    if (args[2] === "get_code_snippet")
      return { stdout: structured({ source: "return 42", qualified_name: "demo.run" }) };
    return { stdout: structured({ callers: [{ qn: "demo.test" }], callees: [] }) };
  });
  assert.equal(calls.length, 4);
  assert.ok(calls.slice(2).every((args) => args.includes("demo.run") && args.includes("demo")));
  const trace = calls.find((args) => args[2] === "trace_path");
  assert.equal(trace[trace.indexOf("--depth") + 1], "1");
  assert.equal(trace[trace.indexOf("--include-tests") + 1], "true");
  assert.match(output, /return 42/);
  assert.match(output, /demo.test/);
});
test("context returns choices for duplicate names and never traces a guess", async () => {
  const calls = [];
  const output = await runWith(["context", "run", "--project", "demo"], (args) => {
    calls.push(args[2]);
    return { stdout: structured({ cols: ["qn"], rows: [["a.run"], ["b.run"]] }) };
  });
  assert.deepEqual(calls, ["search_graph"]);
  assert.match(output, /a.run/);
  assert.match(output, /b.run/);
  assert.match(output, /cbm-axi context/);
});
test("keeps stale path warnings in find and source-free context", async () => {
  for (const command of ["find", "context"]) {
    const output = await runWith(
      [command, "run", ...(command === "context" ? ["--no-source"] : [])],
      (args) => {
        if (args[2] === "list_projects")
          return { stdout: structured({ projects: [{ name: "demo", root_path: process.cwd() }] }) };
        if (args[2] === "trace_path") return { stdout: structured({ callers: [] }) };
        return { stdout: structured({ cols: ["qn", "file"], rows: [["demo.run", "missing.go"]] }) };
      },
    );
    assert.match(output, /stale/);
  }
});

test("refs uses the selected qualified name and returns typed reference locations", async () => {
  const calls = [];
  const output = await runWith(["refs", "run", "--project", "demo"], (args) => {
    calls.push(args);
    if (args[2] === "search_graph")
      return { stdout: structured({ cols: ["qn"], rows: [['demo."run"']] }) };
    return { stdout: structured({ cols: ["kind", "line"], rows: [["CALL_REFERENCE", 17]] }) };
  });
  assert.equal(calls.length, 2);
  const query = calls[1][calls[1].indexOf("--query") + 1];
  assert.ok(query.includes(JSON.stringify('demo."run"')));
  assert.match(query, /CALLS\|CALL_REFERENCE/);
  assert.match(query, /r.line/);
  assert.match(output, /CALL_REFERENCE,17/);
});
test("impact and tests follow inbound calls and keep partial test pages continuable", async () => {
  for (const command of ["impact", "tests"]) {
    const calls = [];
    const output = await runWith([command, "run", "--project", "demo", "--depth", "4"], (args) => {
      calls.push(args);
      if (args[2] === "search_graph")
        return { stdout: structured({ cols: ["qn"], rows: [["demo.run"]] }) };
      return {
        stdout: structured({
          callers: [
            { qn: "prod", test: false },
            { qn: "testOne", test: true },
            { qn: "testTwo", test: "true" },
          ],
          has_more: true,
          next_cursor: "abc",
        }),
      };
    });
    assert.equal(calls.length, 2);
    const args = calls[1];
    assert.ok(args.includes("inbound") && args.includes("4") && args.includes("--include-tests"));
    assert.match(output, /testOne/);
    assert.match(output, /testTwo/);
    if (command === "tests") {
      assert.doesNotMatch(output, /prod/);
      assert.match(output, /cbm-axi tests demo.run .*--cursor abc/);
    } else assert.match(output, /prod/);
  }
});

test("batch shares discovery and version checking, bounds concurrency and preserves order", async () => {
  const io = capture();
  let versions = 0,
    discoveries = 0,
    active = 0,
    peak = 0;
  const queries = Array.from({ length: 7 }, (_, i) => ({ tool: "search_graph", query: "q" + i }));
  await run(["batch", JSON.stringify(queries)], {
    stdout: io.stdout,
    version: "test",
    backend: async (args) => {
      if (args[0] === "--version") {
        versions++;
        return { status: 0, stderr: "", stdout: "0.13.0" };
      }
      if (args[2] === "list_projects") {
        discoveries++;
        return {
          status: 0,
          stderr: "",
          stdout: structured({ projects: [{ name: "here", root_path: process.cwd() }] }),
        };
      }
      const data = JSON.parse(readFileSync(args.at(-1), "utf8"));
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, data.query === "q0" ? 15 : 1));
      active--;
      return {
        status: 0,
        stderr: "",
        stdout: structured({ answer: data.project + "-" + data.query }),
      };
    },
  });
  assert.equal(versions, 1);
  assert.equal(discoveries, 1);
  assert.ok(peak > 1 && peak <= 4);
  assert.deepEqual(
    io.output().match(/here-q\d/g),
    queries.map((item) => "here-" + item.query),
  );
});
test("batch validates every tool before execution and rejects writes and nested batches", async () => {
  for (const tool of [
    "delete_project",
    "ingest_traces",
    "index_repository",
    "manage_adr",
    "tool",
    "batch",
    "constructor",
  ]) {
    let calls = 0;
    const output = await runWith(
      ["batch", JSON.stringify([{ tool: "search_code", pattern: "x" }, { tool }])],
      () => {
        calls++;
        return { stdout: "" };
      },
    );
    assert.equal(calls, 0);
    assert.equal(process.exitCode, 2);
    assert.match(output, /read-only/);
  }
});
test("batch keeps successful answers alongside errors and respects project overrides", async () => {
  const output = await runWith(
    [
      "batch",
      JSON.stringify([{ tool: "index_status" }, { tool: "index_status", project: "other" }]),
      "--project",
      "demo",
    ],
    (args) => {
      const data = JSON.parse(readFileSync(args.at(-1), "utf8"));
      return {
        stdout:
          data.project === "demo"
            ? structured({ project: "demo" })
            : structured({ error: "project not found" }, true),
      };
    },
  );
  assert.match(output, /project: demo/);
  assert.match(output, /project not found/);
  assert.match(output, /failed: 1/);
  assert.equal(process.exitCode, 1);
});
test("read retrieves multiple symbols in one invocation with shared flags", async () => {
  const output = await runWith(
    ["read", "one", "two", "--project", "demo", "--max-lines", "8"],
    (args) => {
      assert.ok(args.includes("--max-lines") && args.includes("8"));
      return {
        stdout: structured({ source: "source-" + args[args.indexOf("--qualified-name") + 1] }),
      };
    },
  );
  assert.match(output, /source-one/);
  assert.match(output, /source-two/);
});

test("caps the complete rendered context including multibyte source, warnings and trace", async () => {
  const output = await runWith(
    ["context", "run", "--project", "demo", "--max-output-tokens", "220"],
    (args) => {
      if (args[2] === "search_graph")
        return { stdout: structured({ cols: ["qn"], rows: [["demo.run"]] }) };
      if (args[2] === "get_code_snippet")
        return { stdout: structured({ source: "λ🍒\n".repeat(900), content_verified: false }) };
      return {
        stdout: structured({
          callers: Array.from({ length: 50 }, (_, i) => ({ qn: "caller" + i })),
        }),
      };
    },
  );
  assert.ok(Buffer.byteLength(output) <= 880);
  assert.match(output, /output_truncated: true/);
  assert.match(output, /stale/);
  assert.match(output, /λ🍒/);
  assert.match(output, /caller0/);
  assert.doesNotMatch(output, /�/);
});
test("batch shares one budget across items and retains failures", async () => {
  const queries = ["one", "two", "bad"].map((qualified_name) => ({
    tool: "get_code_snippet",
    qualified_name,
  }));
  const output = await runWith(
    ["batch", JSON.stringify(queries), "--project", "demo", "--max-output-tokens", "200"],
    (args) => {
      const { qualified_name: name } = JSON.parse(readFileSync(args.at(-1), "utf8"));
      return {
        stdout:
          name === "bad"
            ? structured({ error: "unavailable" }, true)
            : structured({ source: (name + "\n").repeat(500) }),
      };
    },
  );
  assert.ok(Buffer.byteLength(output) <= 800);
  assert.match(output, /output_truncated: true/);
  assert.match(output, /one/);
  assert.match(output, /two/);
  assert.match(output, /unavailable/);
  assert.equal(process.exitCode, 1);
});
test("small budgets return a structured retry hint and invalid budgets fail before discovery", async () => {
  const output = await runWith(
    ["read", "run", "--project", "demo", "--max-output-tokens=32"],
    () => ({ stdout: structured({ source: "x".repeat(4096), name: "long".repeat(100) }) }),
  );
  assert.ok(Buffer.byteLength(output) <= 128);
  assert.match(output, /output_truncated: true/);
  assert.match(output, /--max-output-tokens/);
  for (const budget of ["0", "-1", "bad", "2.2"]) {
    const error = await runWith(["find", "run", "--max-output-tokens", budget], () =>
      assert.fail(),
    );
    assert.equal(process.exitCode, 2);
    assert.match(error, /--max-output-tokens/);
  }
});
test("a batch too large for item previews retains complete leading answers and an omission count", async () => {
  const output = await runWith(
    [
      "read",
      ...Array.from({ length: 20 }, (_, i) => "item" + i),
      "--project",
      "demo",
      "--max-output-tokens",
      "120",
    ],
    (args) => ({ stdout: structured({ source: args[args.indexOf("--qualified-name") + 1] }) }),
  );
  assert.ok(Buffer.byteLength(output) <= 480);
  assert.match(output, /source: item0/);
  assert.match(output, /results_omitted: \d+/);
});

test("successful multi-reads share a compact table and keep the resolved names", async () => {
  const output = await runWith(["read", "first", "second", "--project", "demo"], (args) => {
    const name = args[args.indexOf("--qualified-name") + 1];
    return { stdout: structured({ qualified_name: "demo." + name, source: "return " + name }) };
  });
  assert.match(output, /results\[2\]\{qualified_name,source\}/);
  assert.match(output, /demo.first,return first/);
  assert.match(output, /demo.second,return second/);
  assert.doesNotMatch(output, /get_code_snippet/);
});

test("Git freshness follows the indexed generation on the dashboard and index_status", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "cbm-git-"));
  const root = join(temp, "repo");
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    rmSync(temp, { recursive: true, force: true });
  });
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = join(temp, "cache");
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
  });
  execFileSync("git", ["init", "-q", root]);
  process.chdir(root);
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "change");
    return git("rev-parse", "--short=7", "HEAD");
  };
  writeFileSync("a.js", "one");
  const first = commit();
  let generation = "g1";
  const handler = (args) => ({
    stdout: structured(
      {
        list_projects: { projects: [{ name: "demo", root_path: root }] },
        index_repository: { project: "demo", status: "indexed" },
        index_status: { project: "demo", status: "ready", root_path: root },
        check_index_coverage: { metadata: { generation: "time", store_generation: generation } },
      }[args[2]],
    ),
  });
  const status = () => runWith(["index_status", "--project", "demo"], handler);
  const index = () => runWith(["index_repository", "--repo-path", root], handler);
  assert.match(await status(), /freshness: unknown/);
  await index();
  assert.match(await runWith([], handler), /freshness: current/);
  writeFileSync("a.js", "two");
  assert.match(await status(), /freshness: modified/);
  const second = commit();
  const stale = await runWith([], handler);
  assert.match(stale, /freshness: stale/);
  assert.match(stale, new RegExp('indexed_commit: "?' + first));
  assert.match(stale, new RegExp('current_commit: "?' + second));
  assert.match(stale, /commits_behind: 1/);
  generation = "g2";
  assert.match(await status(), /freshness: unknown/);
  await index();
  assert.match(await status(), /freshness: current/);
  git("switch", "-qc", "diverged", first);
  writeFileSync("a.js", "different");
  commit();
  const diverged = await status();
  assert.match(diverged, /freshness: stale/);
  assert.doesNotMatch(diverged, /commits_behind/);
  writeFileSync("a.js", "local edits");
  generation = "g3";
  await index();
  git("restore", "a.js");
  assert.match(await status(), /freshness: unknown/);
});
