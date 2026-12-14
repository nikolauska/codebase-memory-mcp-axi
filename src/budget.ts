import { encode } from "@toon-format/toon";
import type { AxiCliCommand } from "axi-sdk-js";
import { validation } from "./errors.js";
import { isObject, type JsonObject } from "./shared.js";

const FLAG = "--max-output-tokens";
export const BUDGET_HELP =
  "Use --max-output-tokens <n> (minimum 32) for a combined limit of 4 UTF-8 bytes per token, including help.";

// Match the SDK's TOON encoder, including the newline runAxiCli appends.
function size(value: unknown) {
  return Buffer.byteLength(encode(value)) + 1;
}

export function budgeted(handler: AxiCliCommand<undefined>): AxiCliCommand<undefined> {
  return async (args, context) => {
    const flags: string[] = [];
    let limit: number | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg !== FLAG && !arg.startsWith(FLAG + "=")) {
        flags.push(arg);
        continue;
      }
      const raw = arg === FLAG ? args[++i] : arg.slice(FLAG.length + 1);
      if (
        limit !== undefined ||
        !/^\d+$/.test(raw) ||
        !Number.isSafeInteger(Number(raw) * 4) ||
        Number(raw) < 32
      )
        validation("Expected one --max-output-tokens value of at least 32", BUDGET_HELP);
      limit = Number(raw) * 4;
    }
    const output = await handler(flags, context);
    if (limit === undefined || typeof output === "string" || size(output) <= limit) return output;
    return fit(output, limit);
  };
}

function fit(output: JsonObject, limit: number): JsonObject {
  const notice = {
    output_truncated: true,
    ...(typeof output.failed === "number" ? { failed: output.failed } : {}),
    help: ["Retry with a larger --max-output-tokens"],
  };
  // After removing optional suggestions, share space across sources and lists.
  // Keep whole rows so a shortened symbol or path can never be mistaken for a real one.
  // Reserve room for the first answers when even the batch metadata exceeds the cap.
  if (typeof output.failed === "number" && Array.isArray(output.results)) {
    const entries = output.results;
    let count = entries.length;
    while (count > 1 && size({ ...preview(output, 0), ...notice }) > limit) {
      count = Math.ceil(count / 2);
      output = {
        ...output,
        results: entries.slice(0, count),
        results_omitted: entries.length - count,
      };
    }
  }
  let best: JsonObject = notice;
  let low = 0,
    high = limit;
  while (low <= high) {
    const allowance = Math.floor((low + high) / 2);
    const candidate = { ...preview(output, allowance), ...notice };
    if (size(candidate) <= limit) {
      best = candidate;
      low = allowance + 1;
    } else high = allowance - 1;
  }
  return best;
}

function preview(value: JsonObject, allowance: number): JsonObject {
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "help") continue;
    if (key === "results" && Array.isArray(item) && typeof value.failed === "number") {
      result[key] = item.map((entry) => preview(entry, allowance));
    } else if (Array.isArray(item)) {
      let used = 0;
      const rows = [];
      for (const row of item) {
        used += size(row);
        if (used > allowance) break;
        rows.push(row);
      }
      result[key] = rows;
      if (rows.length < item.length) result[key + "_omitted"] = item.length - rows.length;
    } else if (
      key === "source" &&
      typeof item === "string" &&
      Buffer.byteLength(item) > allowance
    ) {
      // Streaming decode discards an incomplete final UTF-8 sequence.
      result[key] =
        new TextDecoder().decode(Buffer.from(item.slice(0, allowance)).subarray(0, allowance), {
          stream: true,
        }) + "…";
    } else result[key] = isObject(item) ? preview(item, allowance) : item;
  }
  return result;
}
