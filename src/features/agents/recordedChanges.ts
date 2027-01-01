import type { AgentEntry, AgentRecordedChange } from "@/bindings";

const EDIT_TOOL_KINDS = new Set(["edit", "write", "create", "delete", "move"]);

function canonicalRootPrefix(p: string): { prefix: string; rest: string } {
  if (p.startsWith("//")) return { prefix: "//", rest: p.slice(2) };
  if (p.startsWith("/")) return { prefix: "/", rest: p.slice(1) };
  if (/^[A-Za-z]:\//.test(p)) return { prefix: `${p[0]!.toUpperCase()}:/`, rest: p.slice(3) };
  return { prefix: "", rest: p };
}

/** Case-normalized comparison key for paths (handles Windows drive letter casing and slashes). */
export function recordedPathKey(path: string): string {
  const slash = path.replace(/\\/g, "/");
  return /^[A-Za-z]:\//.test(slash) ? `${slash[0]!.toUpperCase()}${slash.slice(1)}` : slash;
}

function normalizeAbsolute(raw: string): string {
  const { prefix, rest } = canonicalRootPrefix(raw);
  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else if (!prefix) parts.push("..");
    } else {
      parts.push(part);
    }
  }
  return `${prefix}${parts.join("/")}`;
}

function normalizePath(raw: string, cwd: string): { key: string; path: string; relPath: string } | null {
  const cleanCwd = normalizeAbsolute(cwd.replace(/\\/g, "/")).replace(/\/+$/, "");
  const cleanRaw = raw.replace(/\\/g, "/");
  const isAbs = cleanRaw.startsWith("/") || /^[A-Za-z]:\//.test(cleanRaw);
  const joined = isAbs ? cleanRaw : cleanCwd ? `${cleanCwd}/${cleanRaw}` : cleanRaw;
  const abs = normalizeAbsolute(joined);
  if (!abs) return null;
  const absKey = recordedPathKey(abs);
  const cwdKey = recordedPathKey(cleanCwd);
  if (cwdKey && (absKey === cwdKey || absKey.startsWith(`${cwdKey}/`))) {
    const rel = abs.slice(cleanCwd.length + 1);
    return rel ? { key: absKey, path: abs, relPath: rel } : null;
  }
  return { key: absKey, path: abs, relPath: abs };
}

/**
 * Fallback recorded-edit list derived from already-loaded conversation entries when connected to
 * an older remote host that does not expose `agent_recorded_changes`.
 */
export function deriveRecordedChangesFromEntries(
  entries: readonly AgentEntry[] | undefined,
  cwd: string,
): AgentRecordedChange[] {
  if (!entries?.length) return [];
  const byKey = new Map<string, AgentRecordedChange>();
  const ensure = (raw: string): { key: string; item: AgentRecordedChange } | null => {
    const norm = normalizePath(raw, cwd);
    if (!norm) return null;
    let item = byKey.get(norm.key);
    if (!item) {
      item = { path: norm.path, relPath: norm.relPath, added: 0, removed: 0, hasBefore: false };
      byKey.set(norm.key, item);
    }
    return { key: norm.key, item };
  };

  // Group by turn so `user.turnDiffs` never double-counts files already emitted by `tool.diffs` in the same turn.
  const turnStarts: number[] = [];
  entries.forEach((entry, index) => {
    if (entry.type === "user" && !entry.steered) turnStarts.push(index);
  });
  const ranges: Array<[number, number]> = [];
  if (!turnStarts.length) {
    ranges.push([0, entries.length]);
  } else {
    if (turnStarts[0]! > 0) ranges.push([0, turnStarts[0]!]);
    for (let i = 0; i < turnStarts.length; i++) {
      ranges.push([turnStarts[i]!, turnStarts[i + 1] ?? entries.length]);
    }
  }

  for (const [start, end] of ranges) {
    const turnToolDiffs = new Set<string>();
    const pendingTurnDiffs: Array<NonNullable<Extract<AgentEntry, { type: "user" }>["turnDiffs"]>> = [];
    for (let i = start; i < end; i++) {
      const entry = entries[i]!;
      if (entry.type === "tool") {
        if (entry.status === "failed") continue;
        for (const diff of entry.diffs) {
          const hit = ensure(diff.path);
          if (hit) {
            turnToolDiffs.add(hit.key);
            hit.item.added += diff.added;
            hit.item.removed += diff.removed;
          }
        }
        if (EDIT_TOOL_KINDS.has(entry.kind)) {
          for (const loc of entry.locations) ensure(loc);
        }
      } else if (entry.type === "user" && entry.turnDiffs?.length) {
        pendingTurnDiffs.push(entry.turnDiffs);
      }
    }
    for (const diffs of pendingTurnDiffs) {
      for (const diff of diffs) {
        const hit = ensure(diff.path);
        if (hit && !turnToolDiffs.has(hit.key)) {
          hit.item.added += diff.added;
          hit.item.removed += diff.removed;
        }
      }
    }
  }

  return [...byKey.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
}
