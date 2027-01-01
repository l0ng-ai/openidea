/**
 * "This project is not loaded" above a build file that project detection does not reach (deep in
 * the project, in a Java module's resources): Load Project adds its folder to
 * `projectStructure.linkedProjects`, Skip stops offering it and the ones below. Maven, Gradle and
 * sbt builds have banners of their own (build-tools): loading them also syncs.
 */
import { useEffect, useState } from "react";
import { create } from "zustand";
import { call, commands, isTauri, type RunConfig } from "@/platform/ipc";
import { validateProjectStructure } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { canHoldProject, isSkippedProject } from "@/platform/projectFiles";
import { registerEditorBanner, type EditorBanner } from "@/workbench/contributions";
import { loadConfigs, useRun } from "./store";

const SKIPPED_KEY = "openidea.skippedProjects:";

/** The files `ide-run` detects projects by. Go and .NET are missing: their projects are found at any depth. */
const BUILD_FILES = new Set([
  "package.json",
  "deno.json",
  "deno.jsonc",
  "Cargo.toml",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "pytest.ini",
  "tox.ini",
  "manage.py",
  "composer.json",
  "phpunit.xml",
  "phpunit.xml.dist",
  "phpunit.dist.xml",
  "Gemfile",
  "Rakefile",
  "rakefile",
  "Rakefile.rb",
  "config.ru",
  "rebar.config",
  "mix.exs",
  "gleam.toml",
  "CMakeLists.txt",
  "build.zig",
  "Package.swift",
  "Makefile",
  "makefile",
  "GNUmakefile",
  "justfile",
  "Justfile",
  ".justfile",
  "project.godot",
  "pubspec.yaml",
]);

const useSkipped = create<{ root: string; dirs: string[] }>(() => ({ root: "", dirs: [] }));

function skippedIn(root: string): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SKIPPED_KEY + root) ?? "[]");
    return Array.isArray(raw) ? raw.filter((d): d is string => typeof d === "string") : [];
  } catch {
    return [];
  }
}

function skip(root: string, dir: string) {
  const dirs = [...new Set([...skippedIn(root), dir])];
  useSkipped.setState({ root, dirs });
  try {
    localStorage.setItem(SKIPPED_KEY + root, JSON.stringify(dirs));
  } catch {
    /* storage unavailable */
  }
}

/** Whether one of the configurations `ids` of the project in `dir` is there already. */
function isLoaded(configs: readonly RunConfig[], ids: readonly string[], dir: string): boolean {
  // A workspace member's configurations are named after its package, not its folder.
  return configs.some((c) => ids.includes(c.id) || (c.kind === "npm" && c.detected && c.cwd === dir));
}

async function load(root: string, dir: string) {
  const settings = (await commands.settingsGet()) as { projectStructure?: unknown };
  if (useProject.getState().project?.root !== root) return;
  const linked = validateProjectStructure(settings.projectStructure).linkedProjects;
  if (!linked.includes(dir))
    await call(commands.settingsSet("project", "projectStructure.linkedProjects", JSON.stringify([...linked, dir])));
  if (useProject.getState().project?.root === root) await loadConfigs();
}

function useUnlinkedProjectBanner(path: string): EditorBanner | null {
  const root = useProject((s) => (s.project?.trusted !== false && !s.project?.workspace ? s.project?.root : null));
  const slash = path.lastIndexOf("/");
  // The root's own build files are always detected.
  const dir = root && path.startsWith(`${root}/`) && slash > root.length ? path.slice(root.length + 1, slash) : null;
  const detection = useWorkflowSettings((s) =>
    s.run.autoDetectConfigurations ? JSON.stringify(s.run.excludedConfigurationTypes) : null,
  );
  const candidate = detection !== null && dir !== null && BUILD_FILES.has(path.slice(slash + 1)) && canHoldProject(dir);
  const session = useSkipped();
  // The configurations loading would add; without any there is nothing to offer.
  const [found, setFound] = useState<{ path: string; detection: string; ids: string[] } | null>(null);
  const ids = found?.path === path && found.detection === detection ? found.ids : null;
  const loaded = useRun((s) => !s.loaded || !ids?.length || isLoaded(s.configs, ids, dir ?? ""));
  useEffect(() => {
    if (!candidate || !isTauri()) return;
    let live = true;
    void call(commands.runLinkableConfigs(path.slice(0, slash))).then(
      (result) => live && setFound({ path, detection, ids: result }),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [candidate, path, slash, detection]);
  if (!candidate || loaded || !root) return null;
  if (isSkippedProject(dir, session.root === root ? session.dirs : skippedIn(root))) return null;
  return {
    text: "This project is not loaded",
    actions: [
      { label: "Load Project", run: () => void load(root, dir) },
      { label: "Skip", run: () => skip(root, dir) },
    ],
  };
}

/** The banner above the build file of a project whose run configurations are not listed. */
export function registerUnlinkedProject(): () => void {
  return registerEditorBanner({ id: "run.unlinkedProject", order: 20, useBanner: useUnlinkedProjectBanner });
}
