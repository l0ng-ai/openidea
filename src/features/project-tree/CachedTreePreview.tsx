/**
 * The remote project's cached tree, drawn beside the progress while the connection starts
 * (#8677). Read-only and without IPC: the window has no project yet, and commands would still
 * run on this desktop. Opening a file waits for the project.
 */
import { useCallback, useMemo, useState } from "react";
import type { FileEntry } from "@/bindings";
import { formatDateTime } from "@/platform/dateFormat";
import { tx } from "@/platform/i18n";
import { fileIconName, folderIconName, Tree } from "@/ui";
import { visibleEntries } from "./model";
import { cachedListings, queueOpen, useOpeningCache } from "./remoteCache";
import { useProjectTree } from "./store";
import styles from "./CachedTreePreview.module.css";

interface PreviewNode {
  path: string;
  name: string;
  dir: boolean;
}

const isDir = (e: FileEntry) => e.kind === "dir" || (e.kind === "symlink" && e.targetKind === "dir");

function cachedStatusText(savedAtMs: number | null, connected: boolean): string {
  if (savedAtMs === null || !Number.isFinite(savedAtMs) || savedAtMs <= 0) {
    return connected ? tx("Cached · Refreshing…") : tx("Cached · Connecting…");
  }
  const time = formatDateTime(new Date(savedAtMs));
  return connected ? tx`Cached from ${time} · Refreshing…` : tx`Cached from ${time} · Connecting…`;
}

export function CachedStatus({ savedAtMs, connected }: { savedAtMs: number | null; connected: boolean }) {
  return (
    <div className={styles.status} role="status" data-project-cached>
      {cachedStatusText(savedAtMs, connected)}
    </div>
  );
}

export function CachedTreePreview({ location }: { location: string }) {
  const cache = useOpeningCache((s) => (s.location === location ? s.cache : null));
  const queued = useOpeningCache((s) => s.queuedOpen);
  const options = useProjectTree((s) => s.options);
  const listings = useMemo(() => (cache ? cachedListings(cache) : null), [cache]);
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const shownExpanded = useMemo(() => expanded ?? new Set(cache?.expanded ?? []), [expanded, cache]);
  const roots = useMemo<PreviewNode[]>(
    () =>
      cache
        ? [{ path: cache.root, name: cache.root.slice(cache.root.lastIndexOf("/") + 1) || cache.root, dir: true }]
        : [],
    [cache],
  );
  const children = useCallback(
    (node: PreviewNode) => {
      const listing = node.dir ? listings?.get(node.path) : undefined;
      return listing?.length
        ? visibleEntries(listing, options).map((e) => ({ path: e.path, name: e.name, dir: isDir(e) }))
        : undefined;
    },
    [listings, options],
  );
  if (!cache) return null;
  return (
    <aside className={styles.island} aria-label={tx("Project")} data-project-preview>
      <div className={styles.header}>{tx("Project")}</div>
      <CachedStatus savedAtMs={cache.savedAtMs} connected={false} />
      <Tree<PreviewNode>
        className={styles.tree}
        roots={roots}
        getKey={(n) => n.path}
        getLabel={(n) => n.name}
        getChildren={children}
        isExpandable={(n) => n.dir}
        getIcon={(n) => (n.dir ? folderIconName() : fileIconName(n.name, n.path))}
        getDetail={(n) => (n.path === queued ? tx("Opens when connected") : undefined)}
        expanded={shownExpanded}
        onExpandedChange={(next) => setExpanded(next)}
        onActivate={(n) => {
          if (!n.dir) queueOpen(n.path);
        }}
        speedSearch
      />
    </aside>
  );
}
