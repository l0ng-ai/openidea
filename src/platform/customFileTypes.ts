/**
 * Settings › Editor › File Types: file types the user defines (`files.customFileTypes`), each
 * with keyword groups and comment delimiters. Their file name patterns are ordinary
 * associations (`files.fileTypes`) of the type's id.
 */
import { addPattern, builtinPatterns, type FileTypeAssociations } from "./fileTypes";
import type { LanguageInfo_Serialize as LanguageInfo } from "./ipc";
import { useProject } from "./project";

export const KEYWORD_GROUPS = 4;
const ID_PREFIX = "custom-";

export interface CustomFileType {
  name: string;
  lineComment: string;
  /** Block comments need both delimiters. */
  blockCommentStart: string;
  blockCommentEnd: string;
  /** Always {@link KEYWORD_GROUPS} lists once validated. */
  keywords: string[][];
  ignoreCase: boolean;
}

export type CustomFileTypes = Record<string, CustomFileType>;

export const EMPTY_CUSTOM_FILE_TYPE: CustomFileType = {
  name: "",
  lineComment: "",
  blockCommentStart: "",
  blockCommentEnd: "",
  keywords: Array.from({ length: KEYWORD_GROUPS }, () => []),
  ignoreCase: false,
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export const isCustomFileType = (id: string) => id.startsWith(ID_PREFIX);

export function validateCustomFileTypes(raw: unknown): CustomFileTypes {
  const out: CustomFileTypes = {};
  if (!isObj(raw)) return out;
  for (const [id, type] of Object.entries(raw)) {
    if (!isCustomFileType(id) || !isObj(type)) continue;
    const groups = Array.isArray(type.keywords) ? type.keywords : [];
    out[id] = {
      name: text(type.name) || id,
      lineComment: text(type.lineComment),
      blockCommentStart: text(type.blockCommentStart),
      blockCommentEnd: text(type.blockCommentEnd),
      keywords: Array.from({ length: KEYWORD_GROUPS }, (_, i) =>
        Array.isArray(groups[i]) ? [...new Set(groups[i].map(text).filter(Boolean))] : [],
      ),
      ignoreCase: type.ignoreCase === true,
    };
  }
  return out;
}

/** An id for a new type named `name` that no language in `taken` has. */
export function newCustomFileTypeId(name: string, taken: readonly string[]): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const base = ID_PREFIX + (slug || "type");
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

/** The type as a language of the backend's list, which only has the definitions. */
export function customLanguageInfo(id: string, type: CustomFileType): LanguageInfo {
  return {
    id,
    name: type.name,
    extensions: [],
    uiMode: id,
    lineComment: type.lineComment || null,
    blockComment:
      type.blockCommentStart && type.blockCommentEnd ? [type.blockCommentStart, type.blockCommentEnd] : null,
    indent: null,
  };
}

/** `languages` with the types of `custom` after them; a definition with the same id stays. */
export function withCustomFileTypes<T extends { id: string }>(
  languages: readonly T[],
  custom: CustomFileTypes,
): Array<T | LanguageInfo> {
  const own = Object.entries(custom).filter(([id]) => !languages.some((l) => l.id === id));
  return [...languages, ...own.map(([id, type]) => customLanguageInfo(id, type))];
}

/** Drops the patterns of a removed type; those it took from a definition go back to it. */
export function removeAssociations(
  assoc: FileTypeAssociations,
  langs: readonly LanguageInfo[],
  id: string,
): FileTypeAssociations {
  const { [id]: removed, ...rest } = assoc;
  let next: FileTypeAssociations = rest;
  for (const pattern of removed?.patterns ?? []) {
    const owner = langs.find(
      (l) => builtinPatterns(l).includes(pattern) && next[l.id]?.removedPatterns.includes(pattern),
    );
    if (owner) next = addPattern(next, langs, owner.id, pattern);
  }
  return next;
}

const rawTypes = ({ settings }: ReturnType<typeof useProject.getState>) =>
  (settings?.files as { customFileTypes?: unknown } | undefined)?.customFileTypes;

let validated: { raw: unknown; types: CustomFileTypes } | null = null;

/** The applied custom file types. */
export function customFileTypes(): CustomFileTypes {
  const raw = rawTypes(useProject.getState());
  if (validated?.raw !== raw || !validated) validated = { raw, types: validateCustomFileTypes(raw) };
  return validated.types;
}

/** Calls `listener` when the applied custom file types change. */
export function onCustomFileTypesChange(listener: () => void): () => void {
  return useProject.subscribe((s, prev) => {
    if (s.settings !== prev.settings && JSON.stringify(rawTypes(s)) !== JSON.stringify(rawTypes(prev))) listener();
  });
}
