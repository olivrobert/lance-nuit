//
// Suite preload: pin `$PIPELINE_HOME` to a fresh EMPTY disposable directory
// and clear `$LANCENUIT_DB`.
//
// Otherwise kit resolution (shared/env/kit-paths.ts) or SQLite store resolution
// would read the real `~/.lance-nuit` or a host-exported `$PIPELINE_HOME` /
// `$LANCENUIT_DB` on the machine running the tests. A shared contract or live
// database there could affect discovery or persistence assertions without
// reproducing in CI or on another developer's machine.
//
// A test that wants to EXERCISE the user root or a custom database path
// reassigns `process.env.PIPELINE_HOME` / `process.env.LANCENUIT_DB` itself,
// or passes an explicit `env` to a subprocess.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedKitHome = mkdtempSync(join(tmpdir(), "pipeline-kit-home-"));
process.env.PIPELINE_HOME = isolatedKitHome;
delete process.env.LANCENUIT_DB;

process.on("exit", () => {
  try {
    rmSync(isolatedKitHome, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on process exit: ignore filesystem errors if already removed or locked.
  }
});
