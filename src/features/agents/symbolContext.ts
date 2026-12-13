/**
 * Conversation context extraction for symbol links in parent-folder sessions: collects file and
 * folder paths from the current reply, current turn, and recent prior turns without subscribing
 * memoized rows to the entries store.
 */
import type { AgentEntry } from "@/bindings";
import { ipcPath, isAbsolutePath } from "@/platform/paths";
import { messageTokens, parseMention, resolveTyped } from "./composerModel";
import { expandHomePath, fileHref, pathLink } from "./conversation";
import { splitLeadingCd } from "./shellCommand";

const MAX_PRIOR_TURNS = 8;
const MAX_SCANNED_ENTRIES = 200;

/** Inline code or prose token naming a folder or extension-less path (relative, POSIX, Windows, or `~/`). */
const RELATIVE_DIR = /^(?:\.\/)?[\w.@-]+(?:\/[\w.@-]+)+\/?$/;
const TRAILING_SLASH_DIR = /^(?:\.\/)?[\w.@-]+\/$/;
const POSIX_ABS_DIR = /^\/[\w.@-]+(?:\/[\w.@-]+)*\/?$/;
const WIN_ABS_DIR = /^[A-Za-z]:[\\/][\w.@-]+(?:[\\/][\w.@-]+)*[\\/]?$/;
const GIT_C_DIR = /\bgit\s+-C\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g;
const MARKDOWN_LINK = /\[([^\][\n]{1,200})\]\(\s*([^)\s]+)\s*\)/g;
const INLINE_CODE = /`([^`\n]{2,240})`/g;

function trimTrailingSlash(path: string): string {
  const normalized = ipcPath(path);
  if (!normalized) return "";
  if (/^\/+$/.test(normalized)) return "/";
  if (/^[A-Za-z]:\/+$/.test(normalized)) return `${normalized.slice(0, 2)}/`;
  return normalized.replace(/\/+$/, "");
}

function joinPath(base: string, rel: string): string {
  const cleanBase = trimTrailingSlash(base);
  const cleanRel = rel.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (!cleanBase) return cleanRel;
  if (!cleanRel) return cleanBase;
  return cleanBase.endsWith("/") ? `${cleanBase}${cleanRel}` : `${cleanBase}/${cleanRel}`;
}

function resolveMaybeRelative(raw: string, cwd: string, home?: string | null): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === ".") return null;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const expanded = expandHomePath(trimmed, home);
    return expanded ? trimTrailingSlash(expanded) : null;
  }
  const normalized = ipcPath(trimmed);
  if (isAbsolutePath(normalized)) return trimTrailingSlash(normalized);
  if (!cwd) return null;
  return trimTrailingSlash(joinPath(cwd, normalized.replace(/\\/g, "/")));
}

/**
 * Resolves an inline folder or extension-less path token (`openidea-iroh-p2p/`,
 * `openidea-iroh-p2p/src-tauri/src`, `.local/wt-foo`, `/abs/dir`) against `cwd` / `home`.
 */
export function folderPathHint(text: string, cwd: string, home?: string | null): string | null {
  const t = text.trim();
  if (!t || /\s|:\/\//.test(t)) return null;
  if (t.startsWith("~/") || t.startsWith("~\\")) {
    const rest = t.slice(2).replace(/\\/g, "/");
    if (!RELATIVE_DIR.test(rest) && !TRAILING_SLASH_DIR.test(rest) && !/^[\w.@-]+$/.test(rest)) return null;
    const expanded = expandHomePath(t, home);
    return expanded ? trimTrailingSlash(expanded) : null;
  }
  if (WIN_ABS_DIR.test(t)) return trimTrailingSlash(t);
  if (POSIX_ABS_DIR.test(t)) {
    // Require either a trailing slash or at least 2 segments so `/a` isn't mistaken for a path.
    const clean = trimTrailingSlash(t);
    return t.endsWith("/") || clean.indexOf("/", 1) > 0 ? clean : null;
  }
  if (TRAILING_SLASH_DIR.test(t) || RELATIVE_DIR.test(t)) {
    return cwd ? trimTrailingSlash(joinPath(cwd, t)) : null;
  }
  return null;
}

/** Strips fenced code blocks so code examples don't skew session path context. */
function stripFencedCode(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (!fence) fence = m[1]![0]!;
      else if (m[1]![0] === fence) fence = null;
      continue;
    }
    if (!fence) out.push(line);
  }
  return out.join("\n");
}

function addUnique(out: string[], seen: Set<string>, path: string | null | undefined) {
  if (!path) return;
  if (seen.has(path)) return;
  seen.add(path);
  out.push(path);
}

/** Extracts directory targets from `cd <dir> &&` and `git -C <dir>` in a shell command. */
export function extractCommandPaths(command: string, cwd: string, home?: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const { dir } = splitLeadingCd(command);
  if (dir && dir !== ".") addUnique(out, seen, resolveMaybeRelative(dir, cwd, home));
  for (const match of command.matchAll(GIT_C_DIR)) {
    const raw = match[1]!.replace(/^(["'])(.*)\1$/, "$2");
    if (raw && raw !== ".") addUnique(out, seen, resolveMaybeRelative(raw, cwd, home));
  }
  return out;
}

/** Extracts file and folder paths mentioned in Markdown prose (links, `@mentions`, inline code). */
export function extractProsePaths(text: string, cwd: string, home?: string | null): string[] {
  const prose = stripFencedCode(text);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of prose.matchAll(MARKDOWN_LINK)) {
    const link = fileHref(m[2]!, cwd, home);
    if (link) addUnique(out, seen, trimTrailingSlash(link.path));
  }
  for (const tok of messageTokens(prose)) {
    if (tok.kind !== "file") continue;
    const mention = parseMention(tok.value);
    if (mention) addUnique(out, seen, trimTrailingSlash(resolveTyped(cwd, mention.rel)));
  }
  for (const m of prose.matchAll(INLINE_CODE)) {
    const raw = m[1]!;
    const link = pathLink(raw, cwd, home);
    if (link) {
      addUnique(out, seen, trimTrailingSlash(link.path));
      continue;
    }
    const dir = folderPathHint(raw, cwd, home);
    if (dir) addUnique(out, seen, dir);
  }
  return out;
}

/** Extracts file and folder paths touched or mentioned by a single conversation entry. */
export function extractEntryPaths(entry: AgentEntry, cwd: string, home?: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  switch (entry.type) {
    case "tool": {
      for (const diff of entry.diffs) addUnique(out, seen, resolveMaybeRelative(diff.path, cwd, home));
      for (const loc of entry.locations) addUnique(out, seen, resolveMaybeRelative(loc, cwd, home));
      const cmd = entry.command || entry.title;
      if (cmd) {
        for (const p of extractCommandPaths(cmd, cwd, home)) addUnique(out, seen, p);
      }
      return out;
    }
    case "user": {
      const imageCount = entry.images?.length ?? 0;
      const attachedFiles = entry.attachments.slice(0, Math.max(0, entry.attachments.length - imageCount));
      for (const file of attachedFiles) addUnique(out, seen, resolveMaybeRelative(file, cwd, home));
      for (const p of extractProsePaths(entry.text, cwd, home)) addUnique(out, seen, p);
      return out;
    }
    case "agent":
    case "thought":
    case "message":
      return extractProsePaths(entry.text, cwd, home);
    case "subagent": {
      if (entry.prompt) {
        for (const p of extractProsePaths(entry.prompt, cwd, home)) addUnique(out, seen, p);
      }
      if (entry.reply) {
        for (const p of extractProsePaths(entry.reply, cwd, home)) addUnique(out, seen, p);
      }
      return out;
    }
    default:
      return out;
  }
}

const isTurnStart = (entry: AgentEntry) => entry.type === "user" && !entry.steered;

function collectRangePaths(
  entries: readonly AgentEntry[],
  fromInclusive: number,
  toInclusive: number,
  cwd: string,
  home: string | null | undefined,
  reverse = false,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (reverse) {
    for (let i = toInclusive; i >= fromInclusive; i--) {
      for (const p of extractEntryPaths(entries[i]!, cwd, home)) addUnique(out, seen, p);
    }
  } else {
    for (let i = fromInclusive; i <= toInclusive; i++) {
      for (const p of extractEntryPaths(entries[i]!, cwd, home)) addUnique(out, seen, p);
    }
  }
  return out;
}

export interface ConversationContext {
  /** Current-turn tiers, closest first: entries before `entryIndex`, then entries after. */
  currentTurn: string[][];
  /** Prior-turn tiers, newest turn first. */
  priorTurns: string[][];
}

/**
 * Returns ordered context-path tiers from closest to farthest around `entryIndex`:
 * current turn entries before `entryIndex`, current turn entries after `entryIndex`,
 * then up to 8 non-empty prior turns newest first.
 */
export function conversationContextTiers(
  entries: readonly AgentEntry[] | null | undefined,
  entryIndex: number | undefined,
  cwd: string,
  home?: string | null,
): ConversationContext {
  if (!entries?.length) return { currentTurn: [], priorTurns: [] };
  const currentTurn: string[][] = [];
  const priorTurns: string[][] = [];
  let scanEnd = entries.length - 1;
  if (entryIndex !== undefined && entryIndex >= 0 && entryIndex < entries.length) {
    let turnStart = 0;
    for (let i = entryIndex; i >= 0; i--) {
      if (isTurnStart(entries[i]!)) {
        turnStart = i;
        break;
      }
    }
    let turnEnd = entries.length;
    for (let i = entryIndex + 1; i < entries.length; i++) {
      if (isTurnStart(entries[i]!)) {
        turnEnd = i;
        break;
      }
    }
    if (entryIndex > turnStart) {
      const before = collectRangePaths(entries, turnStart, entryIndex - 1, cwd, home, true);
      if (before.length) currentTurn.push(before);
    }
    if (entryIndex + 1 < turnEnd) {
      const after = collectRangePaths(entries, entryIndex + 1, turnEnd - 1, cwd, home, false);
      if (after.length) currentTurn.push(after);
    }
    scanEnd = turnStart - 1;
  }

  let scanned = 0;
  let priorCount = 0;
  let idx = scanEnd;
  while (idx >= 0 && priorCount < MAX_PRIOR_TURNS && scanned < MAX_SCANNED_ENTRIES) {
    let start = idx;
    while (start > 0 && !isTurnStart(entries[start]!)) start--;
    scanned += idx - start + 1;
    const paths = collectRangePaths(entries, start, idx, cwd, home, true);
    if (paths.length) {
      priorTurns.push(paths);
      priorCount++;
    }
    idx = start - 1;
  }
  return { currentTurn, priorTurns };
}
