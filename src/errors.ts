import { AxiError } from "axi-sdk-js";

export function validation(message: string, suggestion = "Run `cbm-axi --help`"): never {
  throw new AxiError(message, "VALIDATION_ERROR", [suggestion]);
}

export function operational(message: string, suggestion?: string, code = "BACKEND_ERROR"): never {
  if (/failed to start: .*ENOENT/.test(message)) {
    code = "BACKEND_NOT_FOUND";
    suggestion = "Install `codebase-memory-mcp` globally and ensure it is on `PATH`";
  } else if (/different cache directory/i.test(message)) {
    code = "DAEMON_CONFLICT";
    suggestion = "Check that clients use the same CBM_CACHE_DIR and backend binary";
  } else if (/permission denied|read-only file system|EACCES|EROFS/i.test(message)) {
    code = "BACKEND_PERMISSION";
    suggestion = "Check filesystem access to the backend settings and cache";
  } else if (/could not load saved runtime settings/i.test(message)) {
    code = "BACKEND_CONFIG";
    suggestion = "Check access to the backend runtime settings";
  }
  throw new AxiError(message || "command failed", code, [
    suggestion ?? "Check `codebase-memory-mcp --version` and backend diagnostics",
  ]);
}
