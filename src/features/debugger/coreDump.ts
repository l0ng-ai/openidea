/** Open Core Dump: a crashed Go program's memory in the debugger, read by Delve's `core` mode. */
import type { LaunchConfig } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import { startSession } from "./state";

export interface CoreDumpFiles {
  executable: string;
  core: string;
}

/** What the dialog starts with: the files last opened in this project. */
let last: (CoreDumpFiles & { root: string | null }) | null = null;

const projectRoot = () => useProject.getState().project?.root ?? null;

export function lastCoreDump(): CoreDumpFiles {
  return last && last.root === projectRoot() ? last : { executable: "", core: "" };
}

/** Relative paths are the project's: Delve starts in `root`. */
export function coreDumpConfig({ executable, core }: CoreDumpFiles, root: string): LaunchConfig {
  return {
    name: `${basename(core)} (${basename(executable)})`,
    adapter: "delve",
    request: "launch",
    program: executable,
    args: [],
    cwd: root,
    env: {},
    // Without `stopOnEntry`: that stop always names goroutine 1, the other one the goroutine that crashed.
    extraJson: JSON.stringify({ mode: "core", coreFilePath: core }),
  };
}

export async function openCoreDump(files: CoreDumpFiles): Promise<void> {
  const root = projectRoot();
  if (!root) return;
  last = { ...files, root };
  await startSession(coreDumpConfig(files, root));
}
