import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readRunRowOf, seedRun } from "../../../tests/runs-db.ts";
import { recordRunOrigin } from "./run-origin.ts";

/** A stored run of this test's own project. */
function storedRun(): { runId: string } {
  const dir = mkdtempSync(join(tmpdir(), "run-origin-"));
  const runId = basename(dir);
  seedRun({ schemaVersion: 2, runId, name: "p", pipeline: "p", steps: [] }, { cwd: dir, logDir: dir });
  return { runId };
}

test("records the caller's origin on the run's row", () => {
  const run = storedRun();
  expect(recordRunOrigin(run, { ...process.env, LANCENUIT_ORIGIN: "chief:f-42" })).toBe("chief:f-42");
  expect(readRunRowOf(run.runId)?.origin).toBe("chief:f-42");
});

test("the last caller wins on resume, a caller without the variable leaves it", () => {
  const run = storedRun();
  recordRunOrigin(run, { ...process.env, LANCENUIT_ORIGIN: "chief:first" });
  recordRunOrigin(run, { ...process.env, LANCENUIT_ORIGIN: "chief:second" });
  expect(recordRunOrigin(run, { ...process.env, LANCENUIT_ORIGIN: undefined })).toBeNull();
  expect(readRunRowOf(run.runId)?.origin).toBe("chief:second");
});

test("ignores an origin that is not a plain name", () => {
  const run = storedRun();
  expect(recordRunOrigin(run, { ...process.env, LANCENUIT_ORIGIN: "../x; rm -rf /" })).toBeNull();
  expect(readRunRowOf(run.runId)?.origin).toBeNull();
});

test("a run the database does not hold records nothing", () => {
  expect(recordRunOrigin({ runId: "run-origin-ghost" }, { ...process.env, LANCENUIT_ORIGIN: "x" })).toBeNull();
  expect(recordRunOrigin({}, { ...process.env, LANCENUIT_ORIGIN: "x" })).toBeNull();
});

test("an unusable database never fails the run", () => {
  const home = mkdtempSync(join(tmpdir(), "run-origin-home-"));
  chmodSync(home, 0o500);
  try {
    const env = { ...process.env, PIPELINE_HOME: join(home, "kit"), LANCENUIT_ORIGIN: "chief:f-42" };
    expect(recordRunOrigin(storedRun(), env)).toBeNull();
  } finally {
    chmodSync(home, 0o700);
  }
  expect(readdirSync(home)).toEqual([]);
});
