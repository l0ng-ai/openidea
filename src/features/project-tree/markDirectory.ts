/** "Mark Directory as" (project view context menu): edits Settings › Project Structure. */
import type { FileMove } from "@/bindings";
import { movedPath } from "@/platform/fileOps";
import { tx, txPart } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import {
  PROJECT_STRUCTURE_KEYS,
  effectiveRoots,
  markFolder,
  rootFor,
  rootRole,
  validateProjectStructure,
  type FolderRole,
  type ProjectStructureValid,
} from "@/platform/languageSettings";
import {
  attachedProjectOf,
  currentDetectedRoots,
  currentRoots,
  useProjectRoots,
  type AttachedProject,
} from "@/platform/projectRoots";
import { loadSettings, useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";
import { isInside, joinPath, relativeTo } from "./paths";

const ROLES = [
  ["source", "Sources Root", "folder-source"],
  ["test", "Test Sources Root", "folder-test"],
  ["resources", "Resources Root", "folder-resources"],
  ["testResources", "Test Resources Root", "folder-test-resources"],
  ["excluded", "Excluded", "folder-excluded"],
] as const;

/** Effective role of the folder: marked by the user or detected from a build file. */
export function directoryRole(path: string): FolderRole | null {
  const { project } = useProject.getState();
  if (!project) return null;
  const attached = attachedProjectOf(path);
  if (attached) {
    return rootRole(effectiveRoots(attached.detected, attached.structure), relativeTo(attached.root, path));
  }
  return rootRole(currentRoots(), relativeTo(project.root, path));
}

/** Group by settings owner so marking siblings doesn't overwrite earlier marks. */
function directoryGroups(paths: string[]) {
  const { project } = useProject.getState();
  if (!project || !paths.length) return null;
  const groups = new Map<AttachedProject | null, string[]>();
  for (const path of paths) {
    const member = attachedProjectOf(path);
    const rel = relativeTo(member?.root ?? project.root, path);
    if (!rel || rel === path) return null;
    const group = groups.get(member);
    if (group) group.push(rel);
    else groups.set(member, [rel]);
  }
  return groups;
}

export function markDirectoryMenu(paths: string[]): MenuItem | null {
  const groups = directoryGroups(paths);
  if (!groups) return null;
  const current = new Set<FolderRole | null>();
  const detectedFrom = new Set<string | null>();
  for (const [member, folders] of groups) {
    const roots = member ? effectiveRoots(member.detected, member.structure) : currentRoots();
    for (const folder of folders) {
      current.add(rootRole(roots, folder));
      detectedFrom.add(rootFor(roots, folder)?.detectedFrom ?? null);
    }
  }
  // Attached projects currently support exclusions only.
  const roles = ROLES.filter(([role]) => role === "excluded" || (groups.size === 1 && groups.has(null)));
  const items: MenuItem[] = roles
    .filter(([role]) => !current.has(role))
    .map(([role, label, icon]) => ({
      id: role,
      label,
      icon,
      run: () => void markDirectories(paths, role),
    }));
  const unmark = current.size === 1 && roles.find(([role]) => current.has(role));
  // Say which build file excluded the folder, so it is clear what Cancel Exclusion overrides.
  const [from] = detectedFrom;
  if (unmark && unmark[0] === "excluded" && groups.size === 1 && detectedFrom.size === 1 && from)
    items.push({ kind: "separator" }, { kind: "header", label: tx`Excluded by ${from}` });
  if (unmark)
    items.push({
      id: "unmark",
      label: unmark[0] === "excluded" ? "Cancel Exclusion" : tx`Unmark as ${txPart(unmark[1])}`,
      run: () => void markDirectories(paths, null),
    });
  return items.length ? { id: "markAs", label: "Mark Directory as", submenu: items } : null;
}

/**
 * "Mark File as" for a selection of files: only Excluded (or Cancel Exclusion), as a file can't be
 * a source or resource root. Not offered for a file inside an excluded folder.
 */
export function markFileMenu(paths: string[]): MenuItem | null {
  const groups = directoryGroups(paths);
  if (!groups) return null;
  let excluded = 0;
  for (const [member, files] of groups) {
    const roots = member ? effectiveRoots(member.detected, member.structure) : currentRoots();
    for (const file of files) {
      const role = rootRole(roots, file);
      if (role === "excluded") excluded++;
      else if (rootFor(roots, file)?.kind === "excluded") return null;
    }
  }
  const item: MenuItem =
    excluded === paths.length
      ? { id: "unmark", label: "Cancel Exclusion", run: () => void markDirectories(paths, null) }
      : {
          id: "excluded",
          label: "Excluded",
          icon: "folder-excluded",
          run: () => void markDirectories(paths, "excluded"),
        };
  return { id: "markAs", label: "Mark File as", submenu: [item] };
}

export async function markDirectories(paths: string[], role: FolderRole | null): Promise<void> {
  const groups = directoryGroups(paths);
  if (!groups || !isTauri()) return;
  for (const [member, folders] of groups) {
    const before = member?.structure ?? validateProjectStructure(useProject.getState().settings?.projectStructure);
    const detected = member?.detected ?? currentDetectedRoots();
    const next = folders.reduce((ps, rel) => markFolder(ps, rel, role, detected), before);
    // oxlint-disable-next-line no-await-in-loop -- preserve settings write order
    await saveStructure(member, before, next);
  }
  if (groups.has(null)) await loadSettings();
}

/** Writes the folder lists that differ between `before` and `next`; true if any did. */
async function saveStructure(
  member: AttachedProject | null,
  before: ProjectStructureValid,
  next: ProjectStructureValid,
): Promise<boolean> {
  let changed = false;
  for (const key of PROJECT_STRUCTURE_KEYS) {
    if (JSON.stringify(before[key]) === JSON.stringify(next[key])) continue;
    changed = true;
    const setting = `projectStructure.${key}`;
    const value = JSON.stringify(next[key]);
    // oxlint-disable-next-line no-await-in-loop -- preserve settings write order
    await call(
      member
        ? commands.projectWorkspaceMemberSet(member.root, setting, value)
        : commands.settingsSet("project", setting, value),
    );
  }
  return changed;
}

/**
 * `ps` with the marks of folders (and files) that `moves` renamed or moved within `root`, and of
 * those below them, at their new paths. A mark moved out of `root` stays where it was. `unmarked`
 * stays too: it cancels a root detected from a build file, whose path the build file decides.
 */
export function moveMarks(ps: ProjectStructureValid, root: string, moves: readonly FileMove[]): ProjectStructureValid {
  const next = { ...ps };
  for (const key of PROJECT_STRUCTURE_KEYS) {
    if (key === "unmarked") continue;
    next[key] = [
      ...new Set(
        ps[key].map((rel) => {
          const to = movedPath(joinPath(root, rel), moves);
          return isInside(to, root) ? relativeTo(root, to) : rel;
        }),
      ),
    ];
  }
  return next;
}

/** Rename/Move (and its Undo): as in IDEA, a folder keeps its Mark Directory as role. */
export async function moveMarkedFolders(moves: readonly FileMove[]): Promise<void> {
  const { project, settings } = useProject.getState();
  if (!project || !moves.length || !isTauri()) return;
  const structure = validateProjectStructure(settings?.projectStructure);
  const reload = await saveStructure(null, structure, moveMarks(structure, project.root, moves));
  const { root, attached } = useProjectRoots.getState();
  for (const member of root === project.root ? attached : [])
    // oxlint-disable-next-line no-await-in-loop -- preserve settings write order
    await saveStructure(member, member.structure, moveMarks(member.structure, member.root, moves));
  if (reload) await loadSettings();
}
