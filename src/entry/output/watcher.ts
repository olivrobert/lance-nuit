import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../../shared/runtime/logging.js";
import type { LiveFeed } from "../../shared/runtime/live-feed.js";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Build the pane shell separately from the tmux spawn so the ergonomics contract
 * can be tested without a real tmux session.
 */
export function buildWatcherCommand(live: string, formatterCommand: string, autoClose = false): string {
  const tail = `tail -n +1 -F ${shellQuote(live)}`;
  if (!autoClose) return `${tail} | ${formatterCommand}; read -p "Press Enter to close..."`;

  // The formatter exits on the `runner.finished` marker, but tail would keep
  // waiting: the pipeline runs in its own session so `kill 0` stops both.
  const pipeline = `${tail} | { ${formatterCommand} --auto-close; kill -TERM 0; }`;
  return `setsid bash -c ${shellQuote(pipeline)}`;
}

export function openWatcherPane(feed: LiveFeed, options: { autoClose?: boolean } = {}): string | undefined {
  const live = feed.path();

  // Resolve formatter relative to this file (works whether run from repo or installed copy).
  const outputDir = dirname(fileURLToPath(import.meta.url));
  const formatter = join(outputDir, "stream-formatter.ts");

  // tail -F follows the file in real time via inotify and survives truncation.
  // Pipe to the formatter, which reads stdin; polling is not used by default.
  // The runner's own interpreter runs the formatter: it already loads this
  // TypeScript module, so it needs no separate resolution.
  const formatterCommand = `${shellQuote(process.execPath)} ${shellQuote(formatter)}`;
  const cmd = buildWatcherCommand(live, formatterCommand, options.autoClose);
  const tmuxResult = spawnSync("tmux", ["split-window", "-h", "-d", "-P", `bash -c ${shellQuote(cmd)}`], {
    encoding: "utf-8",
  });

  if (tmuxResult.status === 0) {
    const pane = tmuxResult.stdout?.trim();
    log(`Watcher opened in pane: ${pane} (live feed: ${live})`);
    return pane;
  }

  log("Warning: unable to open tmux pane (is tmux running?)");
  return undefined;
}
