import type { Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import type { RunConfig } from "@/platform/ipc";
import { recipePrefix } from "@/platform/makefile";
import { basename, dirname, relativeDir, relativePath, useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";
import { entryGutter, entryMenuItems, type ScriptEntry } from "./npmGutter";
import { loadConfigs, useRun } from "./store";

const MAKEFILE = /(^|\/)(?:Makefile|makefile|GNUmakefile|[^/]+\.mk)$/;

/** Like ide-run's make_targets, retaining rule lines and grouping multiple goals under one icon. */
export function makeEntries(text: string): ScriptEntry[] {
  const entries: ScriptEntry[] = [];
  let defines = 0;
  let continued = false;
  let prefix = "\t";
  for (const [line, raw] of text.split(/\r?\n/).entries()) {
    const skip = continued;
    continued = raw.endsWith("\\");
    if (skip || raw.startsWith(prefix) || raw.startsWith("\t")) continue;
    const rule = raw.split("#", 1)[0]!.trim();
    if (/^(?:(?:override|export|private)\s+)*define(?:\s|$)/.test(rule)) defines++;
    if (defines) {
      if (rule === "endef") defines--;
      continue;
    }
    prefix = recipePrefix(raw, prefix);
    const colon = rule.indexOf(":");
    if (colon < 1 || /^:{1,3}=/.test(rule.slice(colon))) continue;
    // A target-specific assignment sets a variable without declaring a recipe.
    if (/^::?\s*(?:(?:override|export|private)\s+)*[\w.-]+\s*(?:[:+?!]|::|:::)?=/.test(rule.slice(colon))) continue;
    const head = rule.slice(0, colon).trim();
    if (
      head.includes("=") ||
      head.startsWith("$(") ||
      /^(?:export|override|include|-include|sinclude|vpath|ifeq|ifneq)\s/.test(head)
    )
      continue;
    const targets = head.split(/\s+/).filter((name) => !/^[.-]|[%$/\\()&]/.test(name));
    if (targets.length) entries.push({ name: targets.join(" "), line });
  }
  return entries;
}

export function makeConfig(
  configs: readonly RunConfig[],
  root: string,
  path: string,
  target: string,
): { config: RunConfig; saved: boolean } {
  const dir = relativeDir(root, path);
  const file = basename(path);
  const explicit = file.endsWith(".mk");
  // detect_projects scopes nested ids by appending the project-relative working directory.
  const id = dir ? `make:${target}:${dir}` : `make:${target}`;
  const found = !explicit && configs.find((c) => c.id === id && ((c.cwd ?? "") === dir || c.cwd === dirname(path)));
  if (found) return { config: found, saved: true };
  // An included .mk file can have the same target as the directory's default Makefile.
  return {
    saved: false,
    config: {
      id: `context:make:${relativePath(root, path)}:${target}`,
      name: `make ${target}`,
      kind: "make",
      command: "make",
      args: explicit ? ["-f", file, target] : [target],
      cwd: dir || null,
      env: {},
      detected: true,
      isTest: target === "test" || target === "check",
      debugAdapter: null,
    },
  };
}

async function targetMenu(entry: ScriptEntry, path: string): Promise<MenuItem[]> {
  const root = useProject.getState().project?.root;
  if (!root) return [];
  await loadConfigs();
  if (useProject.getState().project?.root !== root) return [];
  return entry.name.split(" ").flatMap((target) => {
    const { config, saved } = makeConfig(useRun.getState().configs, root, path, target);
    return entryMenuItems(config, saved, !!config.debugAdapter);
  });
}

export function makeGutter(ctx: EditorDocContext): Extension {
  return entryGutter(ctx, MAKEFILE, makeEntries, targetMenu);
}
