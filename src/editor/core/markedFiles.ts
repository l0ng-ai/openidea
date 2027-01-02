/**
 * The marks of files that no editor shows (bookmarks, breakpoints, inline watches). Their lines are in the text the file
 * had when the IDE last read it: when it has another one, on disk or in a hidden tab, they move there as `lineMarks`
 * moves an editor's.
 */
import { ChangeSet, Text } from "@codemirror/state";
import { archiveDiskPath } from "@/platform/fileManager";
import { movedPath, onFileOperation, onFilesMoved, pendingFileMoves } from "@/platform/fileOps";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import type { LineMark } from "@/platform/lineMark";
import { insideAnyOf } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { projectRelative } from "@/platform/projectRoots";
import { isSwitchingTransport, projectLocation } from "@/platform/remote";
import { isVirtualUri } from "@/platform/virtualDocs";
import { contentKey, findStoredMarks, meetStoredMarks, moveStoredMarks, type LineMarkStore } from "./cm/lineMarks";

/** One kind of marks. */
export interface LineMarkSource<T extends LineMark> {
  /** The files that have some. */
  paths(): Iterable<string>;
  marks(path: string): LineMarkStore<T>;
  /** Calls `changed` when marks were added, removed or moved. */
  subscribe(changed: () => void): () => void;
  /** Inline watches: they follow their files without touching what bookmarks and breakpoints do. */
  watches?: boolean;
}

const SAVE_DELAY = 500;
/** The backend doesn't compare larger files (`LARGE_FILE_THRESHOLD`): their text isn't kept. */
const MAX_TEXT = 5 * 1024 * 1024;

/** The text that the marks of a file are in: its `contentKey`, and the project's location on the host that has it. */
interface Origin {
  key: string;
  at: string;
}

const keys = new WeakMap<Text, string>();

function keyOf(doc: Text): string {
  const key = keys.get(doc) ?? contentKey(doc);
  keys.set(doc, key);
  return key;
}

/** Follows the files of some kinds of marks, which are all in the same text. `prefix`: by root, as that is saved. */
function follower(prefix: string) {
  const sources = new Set<LineMarkSource<LineMark>>();
  /** Those whose marks are as they were saved: they were just loaded. */
  const loaded = new Set<LineMarkSource<LineMark>>();
  /** The text that the marks of a file are in: of open documents, and of other files that have marks. */
  const texts = new Map<string, Text>();
  const openPaths = new Set<string>();
  /** The files that had marks when last looked. */
  let marked: ReadonlySet<string> = new Set();
  /** Files that could not be read when last asked: they may be back without an event. */
  const absent = new Set<string>();
  /** `fsStamps` of the files that change without an event, when last asked. */
  const stamps = new Map<string, string | null>();
  /** The project whose marks these are, on its host. */
  let scope: string | null = null;
  let root: string | null = null;
  /** As saved when the project was opened, for marks that are loaded later. */
  let saved: Record<string, Origin> = {};
  /** Files whose marks were set or moved here since. */
  const claimed = new Set<string>();
  /** Where files with marks of another host were moved to: that sets no marks. */
  const carried = new Set<string>();
  /** The lines with marks in open files, when last looked. */
  const openLines = new Map<string, ReadonlySet<number>>();
  /** The latest read of each file; an answer counts only while its read is still here. */
  const reads = new Map<string, object>();
  const waiting: (() => void)[] = [];
  let refreshing = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | null = null;

  /** Only then do changes here say where its marks go: another host can have the same folder with other files. */
  const isHere = (path: string) => claimed.has(path) || (scope !== null && saved[path]?.at === scope);

  /** The marks of `path` as they are saved, in the text `key` names, meet `doc`. */
  function meet(path: string, key: string | undefined, doc: Text) {
    texts.set(path, doc);
    for (const source of sources) meetStoredMarks(source.marks(path), key, doc);
  }

  const linesOf = (path: string) =>
    new Set([...sources].flatMap((s) => s.marks(path).read()).flatMap((m) => (m.lost ? [] : [m.line])));

  /** Lets those look again that wait for the marks to be on their lines. */
  function wake() {
    for (const go of waiting.splice(0)) go();
  }

  function opened(path: string, doc: Text) {
    openPaths.add(path);
    absent.delete(path);
    reads.delete(path);
    // Marks that are back on a line by this were moved here.
    openLines.set(path, linesOf(path));
    const before = texts.get(path);
    if (!before?.eq(doc)) {
      meet(path, before ? keyOf(before) : saved[path]?.key, doc);
      // It changed, and that wasn't read yet or no event told.
      if (before && marked.has(path) && isHere(path)) read([{ path, before }]);
      scheduleSave();
    }
    wake();
  }

  function changed(paths: Iterable<string>, changes: ChangeSet, after: Text, remote: boolean) {
    for (const path of paths) {
      const before = texts.get(path);
      texts.set(path, after);
      if (before?.length === changes.length)
        for (const source of sources) moveStoredMarks(source.marks(path), before, changes, remote);
      if (marked.has(path)) scheduleSave();
    }
  }

  function closed(path: string) {
    openPaths.delete(path);
    openLines.delete(path);
    if ((texts.get(path)?.length ?? 0) > MAX_TEXT) forgetText(path);
    else if (!marked.has(path) || !isHere(path)) texts.delete(path);
  }

  /** Only which text the marks of `path` are in is still known. */
  function forgetText(path: string) {
    const doc = texts.get(path);
    if (doc && isHere(path)) saved[path] = { key: keyOf(doc), at: scope! };
    texts.delete(path);
  }

  /** Reads those again that change without an event, if they did: outside the project, or on a disk mounted again. */
  async function readChanged() {
    const at = scope;
    const paths = [...marked].filter(
      (path) => isClosedFile(path) && (!texts.has(path) || absent.has(path) || projectRelative(path) === null),
    );
    if (!paths.length || !isTauri()) return;
    const now = await call(commands.fsStamps(paths)).catch(() => null);
    if (!now || scope !== at) return;
    const changed = new Set(paths.filter((path, i) => now[i] && now[i] !== stamps.get(path)));
    for (const [i, path] of paths.entries()) stamps.set(path, now[i]!);
    readClosed((path) => changed.has(path));
  }

  const isClosedFile = (path: string) =>
    !openPaths.has(path) && isHere(path) && !isVirtualUri(path) && archiveDiskPath(path) === path;

  /** Reads the closed files with marks again: all of them, or the `affected` ones. */
  function readClosed(affected: (path: string) => boolean = () => true) {
    // The host being connected to may answer already; asked again once the project is open.
    if (!isTauri() || useProject.getState().opening) return;
    read(
      [...marked]
        .filter((path) => isClosedFile(path) && affected(path))
        .map((path) => ({ path, before: texts.get(path) })),
    );
  }

  /** Asks what changed on disk since the texts `before`, and moves the marks. */
  function read(files: { path: string; before?: Text }[]) {
    if (!files.length) return;
    const read = {};
    for (const { path } of files) reads.set(path, read);
    void call(commands.fsDiffTexts(files.map(({ path, before }) => ({ path, text: before?.toString() ?? "" }))))
      .then((found) => {
        for (const [i, { path, before = Text.empty }] of files.entries()) {
          if (reads.get(path) !== read) continue;
          const diff = found[i]!;
          // The branch may not have the file: the marks wait in the text they are in.
          if (diff.kind === "unread") {
            absent.add(path);
            continue;
          }
          absent.delete(path);
          if (diff.kind === "noText") {
            if (!openPaths.has(path)) forgetText(path);
            continue;
          }
          const changes = ChangeSet.of(diff.changes, before.length);
          const doc = changes.apply(before);
          if (openPaths.has(path)) {
            // Edited meanwhile: the marks stay where they are.
            if (!texts.get(path)?.eq(doc)) continue;
            for (const source of sources) findStoredMarks(source.marks(path), before, changes);
            openLines.set(path, linesOf(path));
          } else if (!texts.has(path)) meet(path, saved[path]?.key, doc);
          else if (!changes.empty) {
            texts.set(path, doc);
            for (const source of sources) moveStoredMarks(source.marks(path), before, changes, true);
          }
        }
        // The marks are saved at once too.
        save();
      })
      .catch((e) => console.warn("reading files with marked lines failed", e))
      .finally(() => {
        for (const { path } of files) if (reads.get(path) === read) reads.delete(path);
        wake();
      });
  }

  async function settled(paths: () => string[]): Promise<void> {
    // oxlint-disable-next-line no-await-in-loop -- a file can change again while it is read
    while (refreshing || paths().some((path) => reads.has(path))) await new Promise<void>((go) => waiting.push(go));
  }

  /** Looks which files have marks now. */
  function refresh() {
    // Until all marks of a moved file followed it, some have its old path.
    const moving = pendingFileMoves(useProject.getState().project?.root ?? null);
    if (moving) return void moving.then(refresh);
    refreshing = false;
    const stored = new Set([...carried, ...[...loaded].flatMap((source) => [...source.paths()])]);
    carried.clear();
    // Another kind of marks may have met the file's text already.
    for (const source of loaded)
      for (const path of new Set(source.paths())) {
        const doc = texts.get(path);
        if (doc) meetStoredMarks(source.marks(path), saved[path]?.key, doc);
      }
    loaded.clear();
    const now = new Set([...sources].flatMap((source) => [...source.paths()]));
    // Also one that was moved here with its text: moving it can have changed it, and that event came before.
    const added = new Set([...now].filter((path) => !marked.has(path)));
    for (const path of marked)
      if (!now.has(path)) {
        reads.delete(path);
        absent.delete(path);
        claimed.delete(path);
        openLines.delete(path);
        delete saved[path];
      }
    for (const path of now) {
      if (!openPaths.has(path)) {
        if (added.has(path) && !stored.has(path)) claimed.add(path);
        continue;
      }
      const [before, lines] = [openLines.get(path), linesOf(path)];
      openLines.set(path, lines);
      if (!stored.has(path) && [...lines].some((line) => !before?.has(line))) claimed.add(path);
    }
    marked = now;
    for (const path of texts.keys()) if (!now.has(path) && !openPaths.has(path)) texts.delete(path);
    if (added.size) readClosed((path) => added.has(path));
    scheduleSave();
    wake();
  }

  function scheduleRefresh() {
    if (refreshing) return;
    refreshing = true;
    queueMicrotask(refresh);
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, SAVE_DELAY);
  }

  /** Saves now what `scheduleSave` would later. */
  function flushSave() {
    if (saveTimer !== undefined) save();
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    if (!root || !scope) return;
    // Also those of marks that are not loaded yet.
    const next = { ...saved };
    for (const path of marked) {
      const doc = texts.get(path);
      // Without a text it is still in the one that was saved, if any was.
      if (isHere(path) && (doc || saved[path]?.at !== scope)) next[path] = { key: doc ? keyOf(doc) : "", at: scope };
    }
    try {
      if (Object.keys(next).length) localStorage.setItem(prefix + root, JSON.stringify(next));
      else localStorage.removeItem(prefix + root);
    } catch {
      // Storage full: marks of files that change while the project is closed stay on their line numbers.
    }
  }

  /** Another project's marks are loaded. */
  function load() {
    flushSave();
    texts.clear();
    reads.clear();
    absent.clear();
    stamps.clear();
    claimed.clear();
    carried.clear();
    openLines.clear();
    marked = new Set();
    saved = {};
    root = useProject.getState().project?.root ?? null;
    scope = projectLocation(root);
    if (root)
      try {
        const entries = JSON.parse(localStorage.getItem(prefix + root) ?? "{}") as Record<string, Partial<Origin>>;
        for (const [path, origin] of Object.entries(entries))
          if (typeof origin?.key === "string" && typeof origin.at === "string")
            saved[path] = { key: origin.key, at: origin.at };
      } catch {
        // Corrupt entry: as for marks saved before this was.
      }
    for (const source of sources) loaded.add(source);
    scheduleRefresh();
  }

  function start() {
    load();
    const onFocus = () => void readChanged();
    const listeners = { focus: onFocus, pagehide: flushSave, beforeunload: flushSave };
    for (const [event, listener] of Object.entries(listeners)) window.addEventListener(event, listener);
    const disposers = [
      () => {
        for (const [event, listener] of Object.entries(listeners)) window.removeEventListener(event, listener);
      },
      useProject.subscribe((s, prev) => {
        const to = projectLocation(s.project?.root);
        if (isSwitchingTransport() && to && to !== scope) {
          for (const origin of Object.values(saved)) if (origin.at === scope) origin.at = to;
          scope = to;
          scheduleSave();
        }
        if (scope !== to) load();
        else if (s.project !== prev.project || (prev.opening && !s.opening)) readClosed();
      }),
      onIdeEvent("fsChanged", (e) => {
        if (marked.size) readClosed(insideAnyOf([...e.removed, ...e.created, ...e.modified]));
      }),
      onIdeEvent("excludedDirsChanged", (e) => readClosed(insideAnyOf(e.dirs))),
      onFileOperation((op) => readClosed(insideAnyOf(op.paths))),
      // Before the marks follow: the text they are in goes with them.
      onFilesMoved((moves) => {
        for (const path of marked) if (!isHere(path)) carried.add(movedPath(path, moves));
        for (const [path, doc] of [...texts]) {
          const to = movedPath(path, moves);
          if (to !== path && !openPaths.has(to)) texts.set(to, doc);
        }
        for (const [path, origin] of Object.entries(saved)) saved[movedPath(path, moves)] = origin;
        for (const path of [...claimed]) claimed.add(movedPath(path, moves));
      }),
    ];
    return () => {
      flushSave();
      for (const dispose of disposers) dispose();
    };
  }

  function follow(any: LineMarkSource<LineMark>): () => void {
    sources.add(any);
    loaded.add(any);
    stop ??= start();
    scheduleRefresh();
    const unsubscribe = any.subscribe(scheduleRefresh);
    return () => {
      unsubscribe();
      sources.delete(any);
      loaded.delete(any);
      if (sources.size) return;
      stop?.();
      stop = null;
    };
  }

  return { opened, changed, closed, settled, follow };
}

const shared = follower("openidea.markedFiles.v1:");
/** Apart, as an inline watch must not make the other marks of its file follow another host's text or a pending read. */
const watches = follower("openidea.watchedFiles.v1:");
const followers = [shared, watches];

/** A document with the text `doc` opened at `path`. */
export function markedFileOpened(path: string, doc: Text) {
  for (const f of followers) f.opened(path, doc);
}

/** The open document at `paths` changed to `after`; its editors have moved their marks. */
export function markedFileChanged(paths: Iterable<string>, changes: ChangeSet, after: Text, remote: boolean) {
  for (const f of followers) f.changed(paths, changes, after, remote);
}

export function markedFileClosed(path: string) {
  for (const f of followers) f.closed(path);
}

/** Once the bookmarks and breakpoints are on their lines in those of the files `paths` gives that are being read. */
export const markedFilesSettled = shared.settled;

/** Moves the marks of `source` also while no editor shows their file. */
export function followClosedFiles<T extends LineMark>(source: LineMarkSource<T>): () => void {
  return (source.watches ? watches : shared).follow(source as unknown as LineMarkSource<LineMark>);
}
