# Contributing

cbm-axi requires Node.js 24 or newer and uses npm.

## Set up the repository

Install the locked dependencies from `package-lock.json`:

```sh
npm ci
```

`npm run build` compiles the JavaScript published from `dist/`. Tests use injected backend runners, so routine development does not require a live codebase-memory-mcp installation.

## Validate changes

Run the relevant focused checks while developing, then run the complete project checks before committing or opening a pull request:

```sh
npm run fmt:check
npm run lint
npm test
npm pack --dry-run
```

These commands verify formatting, lint rules, types, tests, and the contents of the npm package. The test command builds the project before running the Node.js test suite.

## Benchmark agent workflows

Run `npm run bench` to exercise 13 scripted workflows against a fixed, injected graph. The script checks expected answers and source fetch counts, then reports CLI commands, backend calls (including version checks), snippet requests, rendered UTF-8 bytes, estimated tokens at four bytes each and median milliseconds over seven runs after a warmup.

Compare the separate and combined context workflows, or two individual reads and a multi-read. The benchmark supplies the project explicitly. Timing covers in-process CLI work, including temporary JSON files for batch requests. It excludes process startup, live graph latency and model inference. The checks measure scripted results, not an AI model's ability to choose commands.
