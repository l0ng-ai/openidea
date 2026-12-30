/**
 * File Types at runtime: Override File Type / Revert File Type Override in the
 * Project view and editor tab menus (`files.fileTypeOverrides`, project scope,
 * as IDEA keeps them per project) and file icons for the user's patterns.
 */
import { executeAction, registerActions } from "@/platform/actions";
import { customFileTypes, onCustomFileTypesChange, withCustomFileTypes } from "@/platform/customFileTypes";
import { movedPath, onFilesMoved } from "@/platform/fileOps";
import { call, commands, isTauri, type FileMove, type LanguageInfo_Serialize as LanguageInfo } from "@/platform/ipc";
import {
  overrideKey,
  sampleFileName,
  userFileType,
  validateFileTypeOverrides,
  validateFileTypes,
  type FileTypeAssociations,
} from "@/platform/fileTypes";
import { tx } from "@/platform/i18n";
import { languageListChanged, onLanguageListChanged } from "@/platform/languageList";
import { isAbsolutePath } from "@/platform/paths";
import { loadSettings, useProject } from "@/platform/project";
import { fileIconName, setFileIconOverride, type IconName, type MenuItem } from "@/ui";
import { notifications, registerMenuGroup, registerOverlay } from "@/workbench/contributions";
import { LanguagePopupHost, openLanguagePopup } from "@/workbench/LanguagePopup";

let languages: LanguageInfo[] | null = null;
let loading: Promise<LanguageInfo[]> | null = null;

function loadLanguages(): Promise<LanguageInfo[]> {
  if (!isTauri()) return Promise.resolve([]);
  return (loading ??= commands
    .languages()
    .then(
      (list) => (languages = withCustomFileTypes(list, customFileTypes()).sort((a, b) => a.name.localeCompare(b.name))),
    )
    .catch(() => {
      loading = null;
      return [];
    }));
}

function currentOverrides(): Record<string, string> {
  return validateFileTypeOverrides(
    (useProject.getState().settings?.files as { fileTypeOverrides?: unknown } | undefined)?.fileTypeOverrides,
  );
}

function currentOverride(path: string): string | undefined {
  return currentOverrides()[overrideKey(path, useProject.getState().project?.root ?? null)];
}

let saving: Promise<void> = Promise.resolve();

/** Writes one after another, each from the overrides the previous one saved, in the project it was asked in. */
function writeOverrides(
  update: (current: Record<string, string>, root: string | null) => Record<string, string> | null,
): Promise<void> {
  const root = useProject.getState().project?.root ?? null;
  const pending = saving.then(async () => {
    if (root !== (useProject.getState().project?.root ?? null)) return;
    const next = update(currentOverrides(), root);
    if (!next) return;
    await call(commands.settingsSet(root ? "project" : "global", "files.fileTypeOverrides", JSON.stringify(next)));
    await loadSettings();
  });
  saving = pending.catch(() => {});
  return pending;
}

function writeOverride(path: string, language: string | null) {
  return writeOverrides((current, root) => {
    const next = { ...current };
    const key = overrideKey(path, root);
    if (language) next[key] = language;
    else delete next[key];
    return next;
  });
}

function movedOverrides(current: Record<string, string>, root: string | null, moves: readonly FileMove[]) {
  return Object.entries(current).flatMap(([key, language]) => {
    const path = root && !isAbsolutePath(key) ? `${root}/${key}` : key;
    const to = movedPath(path, moves);
    return to === path ? [] : [{ key, to: overrideKey(to, root), language }];
  });
}

/** Overrides of renamed or moved files and folders go to the new paths, as IDEA keeps them on the file. */
function followMoves(moves: readonly FileMove[]) {
  // Moves of files without an override don't wait for a save in progress.
  if (!movedOverrides(currentOverrides(), useProject.getState().project?.root ?? null, moves).length) return;
  return writeOverrides((current, root) => {
    const moved = movedOverrides(current, root, moves);
    if (!moved.length) return null;
    const next = { ...current };
    for (const { key } of moved) delete next[key];
    for (const { to, language } of moved) next[to] = language;
    return next;
  }).catch((error: unknown) => {
    notifications().notify({ level: "error", title: "Could not move file type overrides", body: String(error) });
  });
}

function overrideMenu(path: string): MenuItem[] {
  const langs = languages ?? [];
  if (!langs.length) return [];
  const current = currentOverride(path);
  const items: MenuItem[] = [
    {
      label: "Override File Type",
      run: (row) =>
        openLanguagePopup({
          title: tx("Override File Type"),
          current: current ?? null,
          languages: langs,
          anchor: row,
          placement: "right-start",
          onChoose: (language) => void executeAction("file.overrideFileType", { path, language }),
        }),
    },
  ];
  if (current)
    items.push({
      kind: "action",
      action: "file.revertFileTypeOverride",
      arg: { path },
      label: "Revert File Type Override",
    });
  return items;
}

function iconResolver(assoc: FileTypeAssociations): ((name: string) => IconName | null) | null {
  if (!Object.keys(assoc).length || !languages) return null;
  const byId = new Map(languages.map((l) => [l.id, l]));
  return (name) => {
    const id = userFileType(assoc, name);
    const lang = id ? byId.get(id) : undefined;
    const sample = lang && sampleFileName(lang);
    return sample ? fileIconName(sample) : null;
  };
}

export function activateFileTypes(): () => void {
  const syncIcons = () => {
    const files = useProject.getState().settings?.files as { fileTypes?: unknown } | undefined;
    setFileIconOverride(iconResolver(validateFileTypes(files?.fileTypes)));
  };
  void loadLanguages().then(syncIcons);
  const unsub = useProject.subscribe((s, prev) => {
    if (s.settings !== prev.settings) syncIcons();
  });
  const disposers = [
    // Plugins add and remove languages: read the list again.
    onLanguageListChanged(() => {
      loading = null;
      void loadLanguages().then(syncIcons);
    }),
    onCustomFileTypesChange(languageListChanged),
    unsub,
    onFilesMoved(followMoves),
    () => setFileIconOverride(null),
    registerActions([
      {
        id: "file.overrideFileType",
        title: "Override File Type",
        category: "File",
        hidden: true,
        run: ({ arg }) => {
          const { path, language } = (arg ?? {}) as { path?: string; language?: string };
          if (path && language) return writeOverride(path, language);
        },
      },
      {
        id: "file.revertFileTypeOverride",
        title: "Revert File Type Override",
        category: "File",
        hidden: true,
        run: ({ arg }) => {
          const path = (arg as { path?: string } | undefined)?.path;
          if (path) return writeOverride(path, null);
        },
      },
    ]),
    registerOverlay({ id: "workbench.languagePopup", component: LanguagePopupHost }),
    registerMenuGroup({
      id: "settings.fileType",
      menus: ["projectView", "editorTab"],
      order: 90,
      prepare: async () => void (await loadLanguages()),
      items: (_menu, { paths, dirs }) => {
        const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
        return path && !path.includes("://") ? overrideMenu(path) : [];
      },
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
