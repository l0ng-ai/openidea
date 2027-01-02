import { useEffect, useState } from "react";
import { firstFileEditorCandidate } from "./editor";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

// ---------------------------------------------------------------------------
// File decorations: colour / badge / tooltip for a path, shown by the project
// tree, editor tabs, Search Everywhere, etc. Providers (VCS status, problems)
// push decorations into this store; consumers read with `useFileDecoration`.

export interface DecorationSegment {
  text: string;
  icon?: string;
  strike?: boolean;
  label?: string;
  /** CSS colour of this segment; falls back to the suffix colour. */
  color?: string;
  /** CSS values for the segment's font style / effect, e.g. scheme-driven bold or wavy underline. */
  fontWeight?: string;
  fontStyle?: string;
  textDecoration?: string;
  textDecorationThickness?: string;
}

export interface FileDecoration {
  /** CSS colour, normally a token like `var(--vcs-modified)`. */
  color?: string;
  /** Muted text after the name. The IDE's own part (a repository root's branch) and a plugin's note are concatenated, the IDE's first. */
  suffix?: readonly DecorationSegment[];
  suffixColor?: string;
  /** CSS colour tinting the editor tab (a data source's colour on its console). */
  tint?: string;
  /** Display name and icon for a specialized file tab. The path still identifies the document. */
  tabTitle?: string;
  /** Plugin-only presentation; specialized IDE tab labels take precedence. */
  pluginTabTitle?: string;
  pluginTabTooltip?: string;
  tabIcon?: string;
  /** Display name and icon for a Project view row. The path still identifies the file or folder. */
  label?: string;
  icon?: string;
  /** Short badge text, e.g. a problem count. */
  badge?: string;
  tooltip?: string;
  /** Wavy-underline style emphasis for files with errors (IDEA red underline). */
  error?: boolean;
  /** Dim the entry (ignored/excluded). */
  faded?: boolean;
  /** Also decorate ancestor folders (VCS changes, errors). */
  propagate?: boolean;
  /** The path is a folder whose whole content shares this decoration (untracked / ignored folder). */
  subtree?: boolean;
}

interface FileDecorationsState {
  /** provider id → (path → decoration). Later providers win per field. */
  providers: Map<string, Map<string, FileDecoration>>;
  /** Folder paths that contain decorated descendants, per provider. */
  folders: Map<string, Map<string, FileDecoration>>;
  /** `subtree` decorations per provider: folder → decoration for everything below it. */
  subtrees: Map<string, Map<string, FileDecoration>>;
  /** Optional visibility check for a provider's files and propagated folders. */
  filters: Map<string, (path: string) => boolean>;
  /** provider id → (path → label) for providers that currently publish labels. */
  labels: Map<string, Map<string, string>>;
  /** Bumped only when a provider's label decorations are added, changed or removed. */
  labelRevision: number;
}

export const useFileDecorations = create<FileDecorationsState>(() => ({
  providers: new Map(),
  folders: new Map(),
  subtrees: new Map(),
  filters: new Map(),
  labels: new Map(),
  labelRevision: 0,
}));

const providerOrder = ["vcs", "problems"];

/** Refresh visibility without rebuilding a provider's decorations or walking its files. */
export function setFileDecorationFilter(provider: string, visible: ((path: string) => boolean) | null) {
  useFileDecorations.setState((s) => {
    const filters = new Map(s.filters);
    if (visible) filters.set(provider, visible);
    else filters.delete(provider);
    return { filters };
  });
}

function sameSegment(a: DecorationSegment, b: DecorationSegment) {
  return (
    a.text === b.text &&
    a.icon === b.icon &&
    a.strike === b.strike &&
    a.label === b.label &&
    a.color === b.color &&
    a.fontWeight === b.fontWeight &&
    a.fontStyle === b.fontStyle &&
    a.textDecoration === b.textDecoration &&
    a.textDecorationThickness === b.textDecorationThickness
  );
}

function sameSuffix(a: readonly DecorationSegment[] | undefined, b: readonly DecorationSegment[] | undefined) {
  if (a === b) return true;
  if (!a || !b) return !a?.length && !b?.length;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || !sameSegment(x, y)) return false;
  }
  return true;
}

/** Field-wise equality of two decorations; `suffix` is compared segment by segment. */
function sameDecoration(a: FileDecoration, b: FileDecoration) {
  return (
    a.color === b.color &&
    sameSuffix(a.suffix, b.suffix) &&
    a.suffixColor === b.suffixColor &&
    a.tint === b.tint &&
    a.tabTitle === b.tabTitle &&
    a.pluginTabTitle === b.pluginTabTitle &&
    a.pluginTabTooltip === b.pluginTabTooltip &&
    a.tabIcon === b.tabIcon &&
    a.label === b.label &&
    a.icon === b.icon &&
    a.badge === b.badge &&
    a.tooltip === b.tooltip &&
    a.error === b.error &&
    a.faded === b.faded &&
    a.propagate === b.propagate &&
    a.subtree === b.subtree
  );
}

function sameDecorationMap(a: Map<string, FileDecoration>, b: Map<string, FileDecoration>) {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [path, d] of b) {
    const old = a.get(path);
    if (!old || !sameDecoration(old, d)) return false;
  }
  return true;
}

/** Content equality of two label maps; an absent map equals an empty one. */
function sameLabelMap(a: Map<string, string> | undefined, b: Map<string, string> | undefined) {
  if (a === b) return true;
  if (!a?.size || !b?.size) return !a?.size && !b?.size;
  if (a.size !== b.size) return false;
  for (const [path, label] of b) if (a.get(path) !== label) return false;
  return true;
}

/** Every entry is the colourless error-only shape the problems provider publishes. */
function isPlainErrorMap(decorations: Map<string, FileDecoration>) {
  for (const d of decorations.values()) {
    if (d.error !== true || d.propagate !== true || d.color !== undefined || d.subtree) return false;
  }
  return true;
}

/**
 * Incremental ancestor folders for a provider that only publishes colourless error-only
 * decorations (the problems provider) and only gained files. Every folder entry is `{ error: true }`,
 * so the previous map stays valid and only added files' ancestors are walked; the map is copied
 * once on the first new folder and never mutated. Returns undefined when a full rebuild is needed.
 */
function extendErrorFolders(
  prev: Map<string, FileDecoration> | undefined,
  prevFolders: Map<string, FileDecoration> | undefined,
  prevSubtrees: Map<string, FileDecoration> | undefined,
  decorations: Map<string, FileDecoration>,
) {
  if (!prev || !prevFolders || !prevSubtrees || prevSubtrees.size > 0) return undefined;
  if (!isPlainErrorMap(prev) || !isPlainErrorMap(decorations)) return undefined;
  for (const path of prev.keys()) if (!decorations.has(path)) return undefined;
  let folders = prevFolders;
  for (const path of decorations.keys()) {
    if (prev.has(path)) continue;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const dir = path.slice(0, i);
      if (folders.has(dir)) continue;
      if (folders === prevFolders) folders = new Map(prevFolders);
      folders.set(dir, { error: true });
    }
  }
  return { folders, subtrees: prevSubtrees };
}

/** Replaces all decorations of one provider. */
export function setFileDecorations(provider: string, decorations: Map<string, FileDecoration>) {
  const state = useFileDecorations.getState();
  const prev = state.providers.get(provider);
  if (prev && sameDecorationMap(prev, decorations)) return;

  // Labels are recorded for every decorated path, including those without `propagate`.
  let labels: Map<string, string> | undefined;
  for (const [path, d] of decorations) {
    if (d.label !== undefined) (labels ??= new Map()).set(path, d.label);
  }

  const prevFolders = state.folders.get(provider);
  const prevSubtrees = state.subtrees.get(provider);
  const extended = extendErrorFolders(prev, prevFolders, prevSubtrees, decorations);
  let folders: Map<string, FileDecoration>;
  let subtrees: Map<string, FileDecoration>;
  if (extended) {
    folders = extended.folders;
    subtrees = extended.subtrees;
  } else {
    folders = new Map();
    subtrees = new Map();
    for (const [path, d] of decorations) {
      if (d.subtree) subtrees.set(path, { color: d.color, tooltip: d.tooltip, faded: d.faded, error: d.error });
      if (!d.propagate) continue;
      for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
        const dir = path.slice(0, i);
        // An absent field must not overwrite another provider's decoration when merged.
        const folder = folders.get(dir) ?? {};
        if (d.color !== undefined) folder.color ??= d.color;
        if (d.error) folder.error = true;
        folders.set(dir, folder);
      }
    }
  }
  if (prevFolders && sameDecorationMap(prevFolders, folders)) folders = prevFolders;
  if (prevSubtrees && sameDecorationMap(prevSubtrees, subtrees)) subtrees = prevSubtrees;

  useFileDecorations.setState((s) => {
    const sameLabels = sameLabelMap(s.labels.get(provider), labels);
    let nextLabels = s.labels;
    if (!sameLabels) {
      nextLabels = new Map(s.labels);
      if (labels?.size) nextLabels.set(provider, labels);
      else nextLabels.delete(provider);
    }
    return {
      providers: new Map(s.providers).set(provider, decorations),
      folders: new Map(s.folders).set(provider, folders),
      subtrees: new Map(s.subtrees).set(provider, subtrees),
      labels: nextLabels,
      labelRevision: sameLabels ? s.labelRevision : s.labelRevision + 1,
    };
  });
}

/** Nearest `subtree` decoration of an ancestor folder of `path`. */
function inherited(path: string, subtrees: Map<string, FileDecoration> | undefined): FileDecoration | undefined {
  if (!subtrees?.size) return undefined;
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const d = subtrees.get(path.slice(0, i));
    if (d) return d;
  }
  return undefined;
}

/**
 * `head` followed by `tail`, reusing the same array for the same two inputs: the
 * decoration is compared shallowly, so a fresh array on every call would make
 * every subscriber re-render forever.
 */
const joinedSuffixes = new WeakMap<
  readonly DecorationSegment[],
  WeakMap<readonly DecorationSegment[], DecorationSegment[]>
>();

function joinSuffix(head: readonly DecorationSegment[], tail: readonly DecorationSegment[]): DecorationSegment[] {
  let byTail = joinedSuffixes.get(head);
  if (!byTail) {
    byTail = new WeakMap();
    joinedSuffixes.set(head, byTail);
  }
  let joined = byTail.get(tail);
  if (!joined) {
    joined = [...head, ...tail];
    byTail.set(tail, joined);
  }
  return joined;
}

// setFileDecorations replaces `providers` on every real update and never mutates it, so the
// sorted provider ids stay valid for the lifetime of one providers Map.
const orderedIds = new WeakMap<FileDecorationsState["providers"], string[]>();

function providerIds(s: FileDecorationsState) {
  let ids = orderedIds.get(s.providers);
  if (!ids) {
    ids = [...s.providers.keys()].sort((a, b) => providerOrder.indexOf(a) - providerOrder.indexOf(b));
    orderedIds.set(s.providers, ids);
  }
  return ids;
}

function merged(path: string, s: FileDecorationsState): FileDecoration | undefined {
  let out: FileDecoration | undefined;
  // A row has one suffix slot and two owners want it: the IDE puts a repository
  // root's branch there (`vcs-root-sync`) and a plugin puts its own note there.
  // Keep both - the IDE's part first, a plugin note after it - so a plugin's
  // note adds to the branch name instead of being hidden by it.
  let ideSuffix: readonly DecorationSegment[] | undefined;
  let pluginSuffix: readonly DecorationSegment[] | undefined;
  for (const id of providerIds(s)) {
    const d = s.providers.get(id)?.get(path) ?? s.folders.get(id)?.get(path) ?? inherited(path, s.subtrees.get(id));
    if (!d || s.filters.get(id)?.(path) === false) continue;
    const { suffix, ...rest } = d;
    out = { ...out, ...rest };
    if (!suffix?.length) continue;
    if (id.startsWith("plugin:")) pluginSuffix = pluginSuffix ? joinSuffix(pluginSuffix, suffix) : suffix;
    else ideSuffix = ideSuffix ? joinSuffix(ideSuffix, suffix) : suffix;
  }
  if (!out) return undefined;
  if (ideSuffix && pluginSuffix) return { ...out, suffix: joinSuffix(ideSuffix, pluginSuffix) };
  const suffix = ideSuffix ?? pluginSuffix;
  return suffix ? { ...out, suffix } : out;
}

export function getFileDecoration(path: string): FileDecoration | undefined {
  return merged(path, useFileDecorations.getState());
}

const NONE: FileDecoration = {};

/** Reactive decoration for `path` (empty object when undecorated). */
export function useFileDecoration(path: string): FileDecoration {
  return useFileDecorations(useShallow((s) => merged(path, s) ?? NONE));
}

interface DocumentLabel {
  pluginId: string;
  suffix: string;
  setting: string;
}

export const useDocumentLabels = create<{ providers: Map<string, DocumentLabel> }>(() => ({ providers: new Map() }));

export function registerDocumentLabel(editorId: string, rule: DocumentLabel) {
  useDocumentLabels.setState((s) => ({ providers: new Map(s.providers).set(editorId, rule) }));
  return () => {
    const providers = new Map(useDocumentLabels.getState().providers);
    if (providers.get(editorId) !== rule) return;
    providers.delete(editorId);
    useDocumentLabels.setState({ providers });
  };
}

/** Presentation only. Keep the full path and icon for file operations and disambiguation. */
export function documentLabel(
  path: string,
  name: string,
  providers: Map<string, DocumentLabel>,
  settings?: Record<string, Record<string, unknown>>,
) {
  for (const [editor, rule] of providers) {
    if (name.length <= rule.suffix.length || !name.endsWith(rule.suffix)) continue;
    if (settings?.[rule.pluginId]?.[rule.setting] === false || firstFileEditorCandidate(path) !== editor) continue;
    return name.slice(0, -rule.suffix.length);
  }
  return name;
}

// ---------------------------------------------------------------------------
// File icon thumbnails: features can contribute live data-URI thumbnails for
// matching file rows (e.g. vector drawable or Compose ImageVector previews)
// without creating cross-feature imports in the Project tree.

export interface FileIconThumbnailProvider {
  id: string;
  /** Fast, pure path predicate (no disk I/O). */
  matches: (path: string) => boolean;
  /** Returns the currently cached thumbnail data URI for `path`, or `null`. */
  get: (path: string, mtimeMs?: number) => string | null;
  /** Starts loading if needed and calls `onChange` when the thumbnail changes. */
  subscribe: (path: string, mtimeMs: number | undefined, onChange: () => void) => () => void;
}

const useFileIconThumbnailProviders = create<{ providers: readonly FileIconThumbnailProvider[] }>(() => ({
  providers: [],
}));

export function registerFileIconThumbnailProvider(provider: FileIconThumbnailProvider): () => void {
  useFileIconThumbnailProviders.setState((s) => ({
    providers: [...s.providers.filter((p) => p.id !== provider.id), provider],
  }));
  return () => {
    useFileIconThumbnailProviders.setState((s) => ({
      providers: s.providers.filter((p) => p !== provider),
    }));
  };
}

/** Reactive file icon thumbnail contributed for `path`, or `null` when none applies. */
export function useFileIconThumbnail(path: string, mtimeMs?: number): string | null {
  const provider = useFileIconThumbnailProviders((s) =>
    path ? (s.providers.find((p) => p.matches(path)) ?? null) : null,
  );
  const [, setVersion] = useState(0);

  useEffect(() => {
    if (!provider || !path) return;
    return provider.subscribe(path, mtimeMs, () => {
      setVersion((v) => v + 1);
    });
  }, [provider, path, mtimeMs]);

  return provider && path ? provider.get(path, mtimeMs) : null;
}
