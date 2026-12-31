/**
 * Code vision "author" hint beside the usages lens (IDEA's "Thomas +2"): the
 * author of the latest commit touching a declaration's lines, plus how many
 * other people changed them, and whether the declaration is new or modified
 * with uncommitted lines. Blame comes from `vcs_blame`, cached per file
 * and document text; a VCS change (commit, checkout, …) drops the cache.
 */
import type { Text } from "@codemirror/state";
import { call, commands, isTauri, onIdeEvent, type BlameLine } from "@/platform/ipc";
import { dateFormatOptions, formatDay } from "@/platform/dateFormat";
import { tx } from "@/platform/i18n";

export interface AuthorSummary {
  /** Latest author of the range; empty when every line is uncommitted. */
  author: string;
  /** Other distinct authors of the range. */
  others: number;
  /** Every distinct author, latest change first. */
  authors: string[];
  /** When the leading author last changed the range (epoch ms; 0 when unknown). */
  timeMs: number;
  /** `new`: every line is uncommitted; `modified`: only some are; `committed`: none are. */
  status: "new" | "modified" | "committed";
}

const isUncommitted = (l: BlameLine) => /^0+$/.test(l.commit);

/**
 * Authors of 0-based lines `from..=to`, plus whether the range is committed,
 * modified or wholly new; null when the range has no blame lines, or only
 * committed lines carry no author.
 */
export function authorSummary(blame: readonly BlameLine[], from: number, to: number): AuthorSummary | null {
  const latest = new Map<string, number>();
  let lines = 0;
  let uncommitted = 0;
  for (let i = Math.max(0, from); i <= to && i < blame.length; i++) {
    lines++;
    const l = blame[i]!;
    if (isUncommitted(l)) {
      uncommitted++;
      continue;
    }
    if (!l.author) continue;
    const t = l.timeMs ?? 0;
    if ((latest.get(l.author) ?? -Infinity) < t) latest.set(l.author, t);
  }
  if (!lines) return null;
  const authors = [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a);
  const status: AuthorSummary["status"] = uncommitted === 0 ? "committed" : uncommitted === lines ? "new" : "modified";
  if (!authors.length && status === "committed") return null;
  return {
    author: authors[0] ?? "",
    others: Math.max(0, authors.length - 1),
    authors,
    timeMs: authors.length ? (latest.get(authors[0]!) ?? 0) : 0,
    status,
  };
}

/**
 * The date as the blame gutter renders it: the user's
 * pattern when the Date Formats override is on, the system's compact date otherwise. One commit then
 * reads the same in the gutter, the hints and the Git log.
 */
function shortDate(ms: number): string {
  return formatDay(new Date(ms), dateFormatOptions(), true);
}

export function authorLabel(s: AuthorSummary): string {
  if (s.status === "new") return tx("new *");
  const label = s.others ? `${s.author} +${s.others}` : s.author;
  const dated = s.timeMs > 0 ? `${label} ${shortDate(s.timeMs)}` : label;
  if (s.status !== "modified") return dated;
  return dated ? `${dated} *` : tx("Modified");
}

export function authorTooltip(s: AuthorSummary): string {
  if (s.status === "new") return tx("New in the current revision, not committed yet");
  if (s.status === "modified" && !s.author) return tx("Modified in the current revision");
  const date = s.timeMs > 0 ? formatDay(new Date(s.timeMs), dateFormatOptions()) : "";
  const more = s.authors.slice(1).join(", ");
  let text: string;
  if (date)
    text = s.others
      ? tx`Last changed by ${s.author} on ${date}; also ${more}`
      : tx`Last changed by ${s.author} on ${date}`;
  else text = s.others ? tx`Last changed by ${s.author}; also ${more}` : tx`Last changed by ${s.author}`;
  return s.status === "modified" ? `${text} · ${tx("Modified in the current revision")}` : text;
}

interface Entry {
  text: Text | null;
  lines: Promise<BlameLine[] | null>;
  resolved?: BlameLine[] | null;
}

const cache = new Map<string, Entry>();
/** Bound retained snapshots: every entry keeps a whole-document `Text` and blame lines. */
const MAX_CACHED_FILES = 32;
const listeners = new Set<() => void>();
let offVcs: (() => void) | null = null;

/** Drops cached blame and tells editors to fetch it again (VCS changes). */
export function clearBlameCache() {
  cache.clear();
  listeners.forEach((l) => l());
}

function watchVcs() {
  if (!offVcs && isTauri()) offVcs = onIdeEvent("vcsChanged", clearBlameCache);
}

/** Called after a VCS change made cached blame stale; returns the unsubscribe function. */
export function onBlameInvalidated(listener: () => void): () => void {
  watchVcs();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Synchronous peek of already-resolved blame for `path` and `text`; `undefined` while still loading or uncached. */
export function cachedBlameFor(path: string, text: Text): BlameLine[] | null | undefined {
  const hit = cache.get(path);
  return hit && (hit.text === text || hit.text === null) ? hit.resolved : undefined;
}

/**
 * Blame of `path` for the document `text`; null when the file isn't under
 * version control (remembered until the next VCS change).
 */
export function blameFor(path: string, text: Text): Promise<BlameLine[] | null> {
  watchVcs();
  const hit = cache.get(path);
  if (hit && (hit.text === text || hit.text === null)) {
    cache.delete(path);
    cache.set(path, hit);
    return hit.lines;
  }
  const entry: Entry = { text, lines: Promise.resolve(null) };
  entry.lines = call(commands.vcsBlame(path, null, null)).then(
    (lines) => {
      entry.resolved = lines;
      return lines;
    },
    () => {
      entry.text = null;
      entry.resolved = null;
      return null;
    },
  );
  cache.delete(path);
  cache.set(path, entry);
  while (cache.size > MAX_CACHED_FILES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return entry.lines;
}
