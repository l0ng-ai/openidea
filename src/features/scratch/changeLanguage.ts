/**
 * Change Language on a scratch file, as IDEA: a scratch named after its language gets the new language's
 * extension; one with another name keeps it and gets a file type override.
 */
import { runFileRefactoring } from "@/features/project-tree/fileRefactor";
import { loadDir, revealPath } from "@/features/project-tree/store";
import { executeAction } from "@/platform/actions";
import { customFileTypes, withCustomFileTypes } from "@/platform/customFileTypes";
import {
  fileTypeDetector,
  effectivePatterns,
  overrideKey,
  validateFileTypeOverrides,
  validateFileTypes,
} from "@/platform/fileTypes";
import { tx } from "@/platform/i18n";
import { commands, type LanguageInfo_Serialize as LanguageInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { maybeEditorService, notifications, type ContextMenuId } from "@/workbench/contributions";
import { openLanguagePopup } from "@/workbench/LanguagePopup";
import { scratchFileName } from "./model";
import { scratchBackend } from "./scratches";

type Languages = readonly LanguageInfo[];

/** Every language, in the backend's order: of two with the same extension the last one has it. */
export const allLanguages = async (): Promise<Languages> =>
  withCustomFileTypes(await commands.languages(), customFileTypes());

function overrideOf(path: string): string | undefined {
  const { project, settings } = useProject.getState();
  return validateFileTypeOverrides(settings?.files?.fileTypeOverrides)[overrideKey(path, project?.root ?? null)];
}

/** The language a file's name alone gives it. */
function languageByName(name: string, languages: Languages): string | null {
  const fileTypes = useProject.getState().settings?.files?.fileTypes;
  return fileTypeDetector(languages, { fileTypes }, null)(name);
}

/** `name` for `language`, in two parts; null when its extension doesn't tell its language, or wouldn't tell the new one. */
function nameFor(name: string, language: string, languages: Languages): { stem: string; ext: string } | null {
  const from = languages.find((l) => l.id === languageByName(name, languages));
  const ext = languages.find((l) => l.id === language)?.extensions[0];
  if (!from || !ext) return null;
  const lower = name.toLowerCase();
  const suffix = effectivePatterns(from, validateFileTypes(useProject.getState().settings?.files?.fileTypes))
    .filter(({ pattern }) => /^\*\.[^*?]+$/.test(pattern))
    .map(({ pattern }) => pattern.slice(1).toLowerCase())
    .filter((s) => lower.endsWith(s) && lower.length > s.length)
    .sort((a, b) => b.length - a.length)[0];
  if (!suffix) return null;
  const stem = name.slice(0, -suffix.length);
  return languageByName(`${stem}.${ext}`, languages) === language ? { stem, ext } : null;
}

/** Makes the scratch file `path` a `language` file. Returns its path, or null when it could not be renamed. */
export async function changeScratchLanguage(
  path: string,
  language: string,
  languages: Languages,
): Promise<string | null> {
  const slash = path.lastIndexOf("/");
  const [dir, name] = [path.slice(0, slash), path.slice(slash + 1)];
  const override = overrideOf(path);
  const byName = languageByName(name, languages);
  if (language === (override ?? byName)) return path;
  // An override that disagrees with the extension means the name was kept on purpose.
  const next = override && override !== byName ? null : nameFor(name, language, languages);
  if (!next) {
    await executeAction("file.overrideFileType", { path, language });
    return path;
  }
  const to = `${dir}/${scratchFileName(await scratchBackend().listNames(dir), next.ext, next.stem)}`;
  const status = await runFileRefactoring(
    [{ from: path, to }],
    { references: false, textOccurrences: false },
    "Rename",
  );
  if (status !== "done") return null;
  // The file's own override moved with it; a deleted file can have left one at the new name.
  if (overrideOf(to)) await executeAction("file.revertFileTypeOverride", { path: to });
  return to;
}

/** Changes the language, and leaves the focus on the file where its menu was opened. */
async function applyLanguage(menu: ContextMenuId, path: string, language: string, languages: Languages) {
  const active = maybeEditorService()?.activePath() === path;
  try {
    const to = await changeScratchLanguage(path, language, languages);
    if (!to || to === path) return;
    if (menu === "projectView") {
      await loadDir(to.slice(0, to.lastIndexOf("/")), true);
      revealPath(to, true);
    } else if (active) await maybeEditorService()?.openFile(to, { focus: true });
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot change the language of the scratch file",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/** The searchable language list, beside the menu row it was opened from. */
export function chooseScratchLanguage(menu: ContextMenuId, path: string, languages: Languages, row?: HTMLElement) {
  openLanguagePopup({
    title: tx("Change Language"),
    current: overrideOf(path) ?? languageByName(path.slice(path.lastIndexOf("/") + 1), languages),
    languages: [...languages].sort((a, b) => a.name.localeCompare(b.name)),
    anchor: row,
    placement: "right-start",
    onChoose: (language) => void applyLanguage(menu, path, language, languages),
  });
}
