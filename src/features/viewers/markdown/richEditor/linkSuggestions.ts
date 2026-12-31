/**
 * Link target autocomplete for Markdown Live Preview's Link Editor:
 * - In-document `#heading` anchors (GitHub-style unique slugs matching `../render.ts`)
 * - Relative directory browsing (`./`, `../`, `/`) via `commands.pathCompletions`
 * - Workspace file search via `commands.findFiles`
 *
 * Falls back to the in-memory `docBackend()` file map when running outside Tauri
 * and without a remote invoke route (plain-browser development and Playwright E2E).
 */
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { docBackend } from "@/editor/core/backend";
import { call, commands, isTauri } from "@/platform/ipc";
import { hasInvokeRoute } from "@/platform/tauriCore";
import { fileIconName, folderIconName, type IconName } from "@/ui";
import { slugify, uniqueHeadingSlug } from "../render";

export interface DocumentHeading {
  level: number;
  text: string;
  slug: string;
}

export interface LinkSuggestion {
  kind: "heading" | "file" | "folder";
  /** Destination href written into the Link URL field. */
  value: string;
  /** Primary display label. */
  label: string;
  /** Secondary muted hint shown on the trailing edge. */
  detail: string;
  /** Heading level (1–6) when `kind === "heading"`. */
  level?: number;
  /** Native icon name for files and folders. */
  icon?: IconName;
  /** Suggested link display text when the Text input is empty. */
  suggestedText?: string;
}

export type SuggestionQueryMode =
  | { kind: "none" }
  | { kind: "heading"; filter: string }
  | { kind: "path"; dirPrefix: string; baseFilter: string }
  | { kind: "workspace"; query: string };

const MAX_SUGGESTIONS = 8;
const SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

function encodeDestinationSpaces(href: string): string {
  return href.replace(/ /g, "%20");
}

function dirnameOf(filePath: string): string {
  const norm = normalizeSlashes(filePath);
  const slash = norm.lastIndexOf("/");
  if (slash < 0) return "";
  if (slash === 0) return "/";
  return norm.slice(0, slash);
}

/** Computes a Markdown-friendly relative link path from `fromFile` to `toFile`. */
export function relativeLinkPath(fromFile: string, toFile: string): string {
  const fromDir = dirnameOf(fromFile);
  const target = normalizeSlashes(toFile);
  const fromParts = fromDir.split("/").filter(Boolean);
  const toParts = target.split("/").filter(Boolean);

  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common++;
  }
  const ups = fromParts.length - common;
  const rest = toParts.slice(common);
  const rel = ups === 0 ? `./${rest.join("/")}` : `${"../".repeat(ups)}${rest.join("/")}`;
  return encodeDestinationSpaces(rel);
}

/** Extracts headings (H1–H6) from a TipTap/ProseMirror document with unique GitHub slugs. */
export function collectDocumentHeadings(doc: ProseMirrorNode): DocumentHeading[] {
  const slugs = new Map<string, number>();
  const headings: DocumentHeading[] = [];
  doc.descendants((node) => {
    if (node.type.name === "heading") {
      const text = node.textContent.trim();
      if (text) {
        const level = typeof node.attrs.level === "number" ? node.attrs.level : 1;
        const slug = uniqueHeadingSlug(slugs, slugify(text));
        headings.push({ level, text, slug });
      }
      return false;
    }
    return !node.isTextblock && !node.isLeaf;
  });
  return headings;
}

/** Determines which suggestion mode (if any) applies to the raw Link URL input. */
export function classifySuggestionQuery(rawQuery: string, explicitTrigger = false): SuggestionQueryMode {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return explicitTrigger ? { kind: "heading", filter: "" } : { kind: "none" };
  }
  if (trimmed.startsWith("#")) {
    return { kind: "heading", filter: trimmed.slice(1) };
  }
  if (SCHEME_RE.test(trimmed)) {
    return { kind: "none" };
  }
  if (/^\.{1,2}\/|^\//.test(trimmed) || trimmed.endsWith("/")) {
    const slash = trimmed.lastIndexOf("/");
    return {
      kind: "path",
      dirPrefix: trimmed.slice(0, slash + 1),
      baseFilter: trimmed.slice(slash + 1),
    };
  }
  return { kind: "workspace", query: trimmed };
}

function headingSuggestions(doc: ProseMirrorNode, filter: string): LinkSuggestion[] {
  const needle = filter.trim().toLowerCase();
  const headings = collectDocumentHeadings(doc);
  const filtered = needle
    ? headings.filter((h) => h.text.toLowerCase().includes(needle) || h.slug.toLowerCase().includes(needle))
    : headings;
  return filtered.slice(0, MAX_SUGGESTIONS).map((h) => ({
    kind: "heading",
    value: `#${h.slug}`,
    label: h.text,
    detail: `#${h.slug}`,
    level: h.level,
    suggestedText: h.text,
  }));
}

function resolveRelativeDir(fromFile: string, dirPrefix: string): string {
  const baseParts = dirPrefix.startsWith("/") ? [] : dirnameOf(fromFile).split("/").filter(Boolean);
  for (const seg of dirPrefix.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") baseParts.pop();
    else baseParts.push(seg);
  }
  return `/${baseParts.join("/")}`;
}

function memoryBackendFiles(): string[] {
  const backend = docBackend() as { files?: Map<string, string> };
  return backend.files ? [...backend.files.keys()] : [];
}

function memoryPathCompletions(fromFile: string, dirPrefix: string): Array<{ name: string; dir: boolean }> {
  const targetDir = resolveRelativeDir(fromFile, dirPrefix);
  const prefix = targetDir === "/" ? "/" : `${targetDir}/`;
  const entries = new Map<string, boolean>();
  for (const rawPath of memoryBackendFiles()) {
    const path = normalizeSlashes(rawPath);
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      entries.set(rest.slice(0, slash), true);
    } else if (!entries.has(rest)) {
      entries.set(rest, false);
    }
  }
  return [...entries.entries()].map(([name, dir]) => ({ name, dir }));
}

function memoryWorkspaceSearch(query: string): Array<{ path: string; relPath: string }> {
  const needle = query.toLowerCase();
  const out: Array<{ path: string; relPath: string }> = [];
  for (const rawPath of memoryBackendFiles()) {
    const path = normalizeSlashes(rawPath);
    if (path.toLowerCase().includes(needle)) {
      out.push({ path, relPath: path });
    }
  }
  return out.slice(0, MAX_SUGGESTIONS * 2);
}

function mapPathEntries(
  entries: ReadonlyArray<{ name: string; dir: boolean }>,
  dirPrefix: string,
  baseFilter: string,
): LinkSuggestion[] {
  const needle = baseFilter.toLowerCase();
  const sorted = [...entries]
    .filter((entry) => !needle || entry.name.toLowerCase().includes(needle))
    .sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });

  return sorted.slice(0, MAX_SUGGESTIONS).map((entry) => {
    const suffix = entry.dir ? `${entry.name}/` : entry.name;
    const value = encodeDestinationSpaces(`${dirPrefix}${suffix}`);
    return {
      kind: entry.dir ? "folder" : "file",
      value,
      label: suffix,
      detail: value,
      icon: entry.dir ? folderIconName() : fileIconName(entry.name),
      ...(entry.dir ? {} : { suggestedText: entry.name }),
    };
  });
}

async function resolvePathEntries(filePath: string, dirPrefix: string): Promise<Array<{ name: string; dir: boolean }>> {
  if (isTauri() || hasInvokeRoute()) {
    try {
      return await call(commands.pathCompletions(filePath, dirPrefix));
    } catch {
      if (isTauri()) return [];
    }
  }
  return memoryPathCompletions(filePath, dirPrefix);
}

async function resolveWorkspaceMatches(query: string): Promise<Array<{ path: string; relPath: string }>> {
  if (isTauri() || hasInvokeRoute()) {
    try {
      const items = await call(commands.findFiles(query, MAX_SUGGESTIONS * 2));
      return items.map((m) => ({ path: String(m.path), relPath: m.relPath }));
    } catch {
      if (isTauri()) return [];
    }
  }
  return memoryWorkspaceSearch(query);
}

/**
 * Synchronous helper for instant `#heading` suggestions (zero flicker on `#`).
 * Returns `null` when the query needs async file completion.
 */
export function syncLinkSuggestions(
  doc: ProseMirrorNode,
  rawQuery: string,
  explicitTrigger = false,
): LinkSuggestion[] | null {
  const mode = classifySuggestionQuery(rawQuery, explicitTrigger);
  if (mode.kind === "none") return [];
  if (mode.kind === "heading") return headingSuggestions(doc, mode.filter);
  return null;
}

/** Resolves heading, relative path, or workspace file suggestions for the Link URL input. */
export async function queryLinkSuggestions(params: {
  doc: ProseMirrorNode;
  filePath: string;
  rawQuery: string;
  explicitTrigger?: boolean;
}): Promise<LinkSuggestion[]> {
  const { doc, filePath, rawQuery, explicitTrigger = false } = params;
  const mode = classifySuggestionQuery(rawQuery, explicitTrigger);
  if (mode.kind === "none") return [];
  if (mode.kind === "heading") return headingSuggestions(doc, mode.filter);

  if (mode.kind === "path") {
    const entries = await resolvePathEntries(filePath, mode.dirPrefix);
    return mapPathEntries(entries, mode.dirPrefix, mode.baseFilter);
  }

  const matches = await resolveWorkspaceMatches(mode.query);
  const normSelf = normalizeSlashes(filePath);
  const out: LinkSuggestion[] = [];
  const seen = new Set<string>();
  for (const match of matches) {
    const fullPath = normalizeSlashes(match.path);
    if (fullPath === normSelf) continue;
    const relHref = relativeLinkPath(filePath, fullPath);
    if (seen.has(relHref)) continue;
    seen.add(relHref);
    const name = fullPath.slice(fullPath.lastIndexOf("/") + 1) || relHref;
    out.push({
      kind: "file",
      value: relHref,
      label: name,
      detail: relHref,
      icon: fileIconName(name, fullPath),
      suggestedText: name,
    });
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}
