//
// Live run feed. It belongs to the composition root rather than to boot: it wires
// a concrete `FileLiveFeed` into the runtime port, and it depends on
// `run.run_dir`, which is only available after `loadOrCreateRun`.

import { FileLiveFeed } from "../output/live-feed.js";
import { openWatcherPane } from "../output/watcher.js";
import { RUNNER_STATE_ENV } from "../../shared/env/runner-env.js";
import { configuredLiveFeed, type LiveFeed, setRunnerLiveFeed } from "../../shared/runtime/live-feed.js";

/** The run's live feed (`feed.jsonl`): runner output, bash output and the raw
 * backend stream, appended so a resume does not truncate it. The journal, in
 * the runs database, keeps the contract events only. */
export function startLiveFeed(runDir: string, watch: boolean, options: { autoClose?: boolean } = {}): LiveFeed {
  const feed = new FileLiveFeed({ runDir });
  const path = feed.path();

  // Child processes can receive the feed path only through the environment.
  process.env[RUNNER_STATE_ENV.liveFeed] = path;

  setRunnerLiveFeed(feed);
  feed.ensure();
  if (watch) openWatcherPane(feed, { autoClose: options.autoClose });
  return feed;
}

/** The one writer of the terminal marker the auto-closing watcher waits for.
 * The signal path and the final report may both write it: the formatter stops
 * at the first one, so a second marker is harmless. */
export function markLiveFeedFinished(status: string | undefined): void {
  const feed = configuredLiveFeed();
  if (!feed) return;
  feed.append({ type: "runner.finished", status: status ?? "UNKNOWN", ts: new Date().toISOString() });
}
