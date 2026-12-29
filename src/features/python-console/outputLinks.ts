/** Clickable locations in the Python Console output: per-line splitting and opening files and URLs. */
import { call, commands, isTauri } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { findOutputLinks, joinPath, type FileTarget, type OutputLink } from "@/platform/outputLinks";
import { ipcPath, isAbsolutePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import type { Span } from "@/ui/ansi";
import { editorService } from "@/workbench/contributions";

export interface OutputLine {
  spans: Span[];
  text: string;
  /** Whether the output continues with a newline after this line. */
  newline: boolean;
  links: OutputLink[];
}

const MAX_CACHED_LINES = 2000;
const lineLinkCache = new Map<string, OutputLink[]>();

/** URLs and printed file paths; other parser targets need the Run feature's project index. */
function linksForLine(text: string): OutputLink[] {
  const cached = lineLinkCache.get(text);
  if (cached !== undefined) return cached;
  if (lineLinkCache.size >= MAX_CACHED_LINES) lineLinkCache.clear();
  const links = findOutputLinks(text).filter(
    (l) => l.kind === "url" || (l.kind === "file" && l.target.resolve === "path"),
  );
  lineLinkCache.set(text, links);
  return links;
}

/**
 * Splits the flat output into lines, keeping each piece's ANSI style. Newlines stay between the
 * rendered lines, so the text on screen and the text a selection copies are unchanged.
 */
export function splitOutputLines(output: readonly Span[]): OutputLine[] {
  const lines: OutputLine[] = [];
  let spans: Span[] = [];
  let text = "";
  const end = (newline: boolean) => {
    lines.push({ spans, text, newline, links: linksForLine(text) });
    spans = [];
    text = "";
  };
  for (const span of output) {
    const { text: value, ...style } = span;
    const parts = value.split("\n");
    parts.forEach((part, i) => {
      if (part) {
        spans.push({ ...style, text: part });
        text += part;
      }
      if (i < parts.length - 1) end(true);
    });
  }
  if (spans.length > 0) end(false);
  return lines;
}

/**
 * The absolute path a printed path resolves to: absolute ones as they are, relative ones against
 * the project root (the console's working directory). Null when there is no root to resolve against.
 */
export function resolveConsolePath(path: string, root: string | null | undefined): string | null {
  if (!path) return null;
  const base = root ? ipcPath(root) : null;
  if (!base && !isAbsolutePath(path)) return null;
  return joinPath(base ?? "/", path);
}

/** Desktop files are checked before opening; browsers and tests have no filesystem to ask. */
async function exists(path: string): Promise<boolean> {
  if (!isTauri()) return true;
  try {
    return (await call(commands.fsEntryKind(path))) !== "dir";
  } catch {
    return false;
  }
}

/** The printed path and the spaced-path fallback, both resolved; null for targets this console cannot resolve. */
function candidatePaths(
  target: FileTarget,
  root: string | null | undefined,
): { primary: string | null; fallback: string | null } | null {
  if (target.resolve !== "path") return null;
  return {
    primary: resolveConsolePath(target.path, root),
    fallback: target.fallbackPath ? resolveConsolePath(target.fallbackPath, root) : null,
  };
}

/** The file a link points at, printed path first and the spaced-path fallback second. */
export async function resolveFileTarget(
  target: FileTarget,
  root: string | null | undefined = useProject.getState().project?.root,
): Promise<string | null> {
  const candidates = candidatePaths(target, root);
  if (!candidates) return null;
  const { primary, fallback } = candidates;
  if (primary && (await exists(primary))) return primary;
  if (fallback && fallback !== primary && (await exists(fallback))) return fallback;
  return null;
}

function openInEditor(path: string, target: FileTarget): Promise<void> {
  const selection = target.line ? { line: target.line - 1, col: Math.max(0, (target.col ?? 1) - 1) } : undefined;
  return editorService().openFile(path, { selection, focus: true });
}

/** Opens a file target in the editor; 1-based printed positions become the editor's 0-based selection. */
export async function openFileTarget(
  target: FileTarget,
  root: string | null | undefined = useProject.getState().project?.root,
): Promise<void> {
  if (!isTauri()) {
    // Without a desktop filesystem to check, resolve and call the editor before yielding.
    const candidates = candidatePaths(target, root);
    const path = candidates && (candidates.primary ?? candidates.fallback);
    if (path) await openInEditor(path, target);
    return;
  }
  const path = await resolveFileTarget(target, root);
  if (!path) return;
  await openInEditor(path, target);
}

/** An unopenable link leaves the console as it was. */
async function openUrlLink(url: string): Promise<void> {
  try {
    await openExternalUrl(url, { allowHandlers: true });
  } catch {
    // The browser could not be started.
  }
}

/** Opens a clicked console link: URLs in the browser, file paths in the editor at the printed line. */
export function openOutputLink(link: OutputLink): void {
  if (link.kind === "url") {
    void openUrlLink(link.url);
    return;
  }
  void openFileTarget(link.target).catch(() => {});
}
