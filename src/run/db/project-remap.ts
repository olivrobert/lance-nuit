//
// Moving a project's runs and scans from one root to another: the single rule
// shared by `import-runs --remap-project` (a bundle exported from another
// machine) and `db rebind` (a project moved on this machine).

import { basename } from "node:path";

export interface ProjectRemap {
  readonly from: string;
  readonly to: string;
}

/** Where a run or a scan lives on disk; `logDir` and `cwd` are absent for a scan. */
export interface ProjectPlacement {
  readonly projectRoot: string;
  readonly projectName: string;
  readonly logDir: string | null;
  readonly cwd: string | undefined;
}

/** Longest `from` first, so a nested project is not captured by its parent. */
export function orderRemaps(remaps: readonly ProjectRemap[]): ProjectRemap[] {
  return [...remaps].sort((a, b) => b.from.length - a.from.length);
}

/** `path` moved under the first remap whose `from` contains it, or `null`. */
export function remapPath(path: string, ordered: readonly ProjectRemap[]): string | null {
  for (const { from, to } of ordered) {
    if (path === from) return to;
    if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
  }
  return null;
}

export function projectNameOf(root: string): string {
  return basename(root) || root;
}

/** The placement once moved; each path is moved on its own, the project's name
 *  follows its root only. `ordered` comes from `orderRemaps`. */
export function remapPlacement(placement: ProjectPlacement, ordered: readonly ProjectRemap[]): ProjectPlacement {
  const projectRoot = remapPath(placement.projectRoot, ordered);
  const cwd = placement.cwd === undefined ? undefined : (remapPath(placement.cwd, ordered) ?? placement.cwd);
  return {
    projectRoot: projectRoot ?? placement.projectRoot,
    projectName: projectRoot === null ? placement.projectName : projectNameOf(projectRoot),
    logDir: placement.logDir === null ? null : (remapPath(placement.logDir, ordered) ?? placement.logDir),
    cwd,
  };
}
