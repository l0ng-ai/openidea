/**
 * One DocModel per open backend document (shared by every tab / split
 * showing the file) and the manager that opens, saves and closes them.
 */
import {
  ChangeSet,
  Transaction,
  type Annotation,
  type EditorState,
  type StateEffect,
  type Text,
} from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { LanguageDescription, LanguageSupport } from "@codemirror/language";
import type { EditorConfigProps } from "@/bindings";
import type {
  DocId,
  DocumentInfo,
  EditorSettings,
  FileSettings,
  OutlineItem,
  Settings,
  SyntaxHighlights,
} from "@/platform/ipc";
import {
  HEAVY_LIMIT,
  _emitEditorEvent,
  _saveParticipants,
  isLibraryPath,
  isLibrarySource,
  isModuleFile,
  mirroredChange,
  onLibraryRootsChanged,
  remoteChange,
  useEditorRegistry,
  type EditorDocContext,
} from "@/editor/api";
import { onPhoneReconnect, usePhoneRecovery } from "@/phone/session";
import { isCustomFileType, onCustomFileTypesChange } from "@/platform/customFileTypes";
import { useProject } from "@/platform/project";
import { inLinkedModule, useProjectRoots } from "@/platform/projectRoots";
import { isUntitledUri, isVirtualUri } from "@/platform/virtualDocs";
import { moveResults } from "@/editor/resultPositions";
import { markedFileChanged, markedFileClosed, markedFileOpened } from "../markedFiles";
import { DocSync, type Scheduler, frameScheduler } from "../sync/DocSync";
import type { DocBackend, DocDirtyEvent, LanguageInfo } from "../backend";
import {
  findLanguageDescription,
  languageInfo,
  loadLanguageInfos,
  refreshLanguageInfos,
  loadSupport,
  loadedSupport,
  commentTokens,
  uiModeForPath,
} from "../cm/languages";
import { foldEffect } from "@codemirror/language";
import { backendFolds, compactFoldFits, setBackendFolds, type BackendFold } from "../cm/folding";
import { SCRIPT_RANGE_LANGUAGES, setScriptRanges } from "../cm/scriptRanges";
import { setSyntaxHighlights } from "../cm/syntaxHighlight";
import {
  appearanceEffects,
  caretFor,
  compartments,
  detectIndent,
  distractionFreeExtension,
  effectiveIndent,
  foldingFor,
  fontExtension,
  hardWrapAt,
  heavyExtension,
  indentExtension,
  prefsFor,
  prefsOf,
  readOnlyExtension,
  stickyExtension,
  wrapExtension,
  type EffectiveIndent,
} from "../cm/setup";
import { localAppearanceField, setMethodLines, softWrapActive } from "../cm/prefs";
import type { EditorSlot } from "./slot";
import { tx } from "@/platform/i18n";
import { logError } from "@/platform/errorLog";
import { WorkspaceHistory } from "./workspaceHistory";
import { saveCleanupTransactionOptions } from "../cm/saveCleanupHistory";
import { useDocMeta, useOutline, type Banner, type DocMeta } from "./docMeta";

export type { DocMeta } from "./docMeta";
export { useDocMeta, useOutline } from "./docMeta";

/**
 * Whether a comment fold is the file header (as opposed to a documentation
 * comment). Both conditions must hold: the fold sits at the top of the file
 * (its first line is at or before the first code line) and that line starts
 * with a comment token. Otherwise ordinary documentation comments further down
 * would follow the file-header toggle. A Python module docstring opens with
 * quotes, so it is documentation even though it is the first thing in the file.
 *
 * Line numbers are 1-based; `firstCodeLine` is 0 when the file has no code line
 * (only blanks / shebang), in which case nothing is a header.
 */
export function isFileHeaderFold(
  foldLine: number,
  firstCodeLine: number,
  line: string,
  lineComment: string | null | undefined,
  blockComment: readonly [string, string] | null | undefined,
): boolean {
  if (firstCodeLine === 0 || foldLine > firstCodeLine) return false;
  const text = line.trimStart();
  if (lineComment && text.startsWith(lineComment)) return true;
  if (blockComment && text.startsWith(blockComment[0])) return true;
  return false;
}

/** 1-based number of the first line that is neither blank nor a shebang; 0 when there is none. */
function firstCodeLine(state: EditorState): number {
  for (let n = 1; n <= state.doc.lines; n++) {
    const t = state.doc.line(n).text.trim();
    if (t && !t.startsWith("#!")) return n;
  }
  return 0;
}

/** Whether comment fold `r` is the file header (see `isFileHeaderFold`). */
function isHeaderComment(state: EditorState, r: BackendFold, firstCode: number, info: LanguageInfo | undefined) {
  const first = state.doc.lineAt(r.from);
  return isFileHeaderFold(first.number, firstCode, first.text, info?.lineComment, info?.blockComment);
}

/** The documentation comment folds: every comment fold but the file header. */
export function docCommentFolds(state: EditorState, info: LanguageInfo | undefined): BackendFold[] {
  const firstCode = firstCodeLine(state);
  return (state.field(backendFolds, false) ?? []).filter(
    (r) => r.kind === "comment" && !isHeaderComment(state, r, firstCode, info),
  );
}

/** A view attached to a document outside the tab system (see `attachment.ts`). */
export interface DocAttachmentTarget {
  /** Applies changes that are already in the model (another view / the backend). */
  applyExternal(changes: ChangeSet, annotations: Annotation<unknown>[]): void;
  /** Secondary views that share the text tab's undo history hand it over as tabs open/close. */
  historyState?(): EditorState | null;
  adoptHistory?(state: EditorState): void;
}

const REFRESH_DELAY = 450;
/** Pacing of the re-asks when a plugin syntax provider missed the ask (#11157: empty answer kept forever). */
export const HIGHLIGHTS_RETRY_DELAY = 3000;
export const HIGHLIGHTS_RETRY_MAX = 5;
/**
 * Languages whose stream mode works from word lists, so the grammar's highlights are drawn
 * over it: Kotlin declaration roles, Shell commands, function names and `local`, F#
 * functions, types and members, Scala keywords, types and definitions, and Unity YAML
 * headers, document markers, IDs and GUIDs over the YAML mode.
 */
const GRAMMAR_SUPPLEMENTED = new Set(["kotlin", "scala", "shellscript", "fsharp", "fsharp.signature", "unity-yaml"]);
function bannerFor(info: DocumentInfo, large = !!info.large): Banner {
  // Virtual documents (library classes) get their own notice from the editor area.
  if (info.uri) return null;
  if (info.readOnly && !info.text.length) return "binary";
  if (info.tooLarge ?? (info.readOnly && info.large)) return "tooLarge";
  if (large) return "codeInsightDisabled";
  // Library sources are read-only without a notice, as in IDEA; the status bar's lock shows it.
  return info.readOnly && !isLibraryPath(info.path) ? "readOnly" : null;
}

function countUtf8BytesUntil(chunk: string, bytes: number, limit: number): number {
  for (let i = 0; i < chunk.length; i++) {
    const code = chunk.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < chunk.length) {
      const next = chunk.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return -1;
  }
  return bytes;
}

function stringExceedsByteLimit(text: string, limit: number): boolean {
  if (text.length > limit) return true;
  if (text.length * 3 <= limit) return false;
  return countUtf8BytesUntil(text, 0, limit) < 0;
}

/** Ranges touched since the last save (in current-document coordinates). */
export class ModifiedRanges {
  ranges: Array<[number, number]> = [];
  all = false;
  private left: Array<[number, number]> = [];

  /** The save about to run leaves `parts` of the text as they are: what was touched there is still to tidy after it. */
  leave(parts: Array<[number, number]>) {
    this.left = parts;
  }

  /** The text is on disk: only what the save left stays. */
  saved() {
    const touched = this.all ? this.left : this.ranges;
    this.ranges = this.left.flatMap(([from, to]) =>
      touched
        .filter(([a, b]) => a <= to && from <= b)
        .map(([a, b]): [number, number] => [Math.max(a, from), Math.min(b, to)]),
    );
    this.left = [];
    this.all = false;
  }

  map(changes: ChangeSet) {
    // Read once: a change set adds up its length each time.
    const { length } = changes;
    this.left = this.left.filter(([, b]) => b <= length).map(([a, b]) => [changes.mapPos(a, 1), changes.mapPos(b, -1)]);
    if (this.all) return;
    // A range past the end belongs to another version of the text; mapping it would throw out of the
    // edit (before the document is marked dirty, so the edit would never be saved). Drop it instead.
    const kept = this.ranges.filter(([, b]) => b <= length);
    if (kept.length < this.ranges.length)
      console.warn(`modified ranges past the end (${length}) dropped`, this.ranges.length - kept.length);
    this.ranges = kept.map(([a, b]): [number, number] => [changes.mapPos(a, -1), changes.mapPos(b, 1)]);
  }

  add(changes: ChangeSet) {
    if (this.all) return;
    this.map(changes);
    changes.iterChangedRanges((_fa, _ta, fromB, toB) => this.ranges.push([fromB, toB]), true);
    if (this.ranges.length > 2000) {
      this.ranges.sort((x, y) => x[0] - y[0]);
      const merged: Array<[number, number]> = [];
      for (const r of this.ranges) {
        const last = merged[merged.length - 1];
        if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
        else merged.push([r[0], r[1]]);
      }
      this.ranges = merged;
      if (merged.length > 2000) this.all = true;
    }
  }

  /**
   * `changes` put back text from the VCS version (a rollback): what they inserted is not an edit
   * of the user's, so save cleanup leaves it alone; ranges recorded there before are dropped.
   */
  restore(changes: ChangeSet) {
    if (this.all) return;
    this.map(changes);
    const restored: Array<[number, number]> = [];
    changes.iterChangedRanges((_fa, _ta, fromB, toB) => restored.push([fromB, toB]), true);
    this.ranges = this.ranges.filter(([a, b]) => !restored.some(([from, to]) => from <= a && b <= to));
  }

  clear() {
    this.ranges = [];
    this.left = [];
    this.all = false;
  }
}

/**
 * User events of edits that put back text as it was: a diff's revert arrow, a gutter rollback,
 * or undo (which also takes back a save cleanup applied to that text).
 */
const RESTORE_EVENTS = ["revert", "input.rollback", "undo"];

/** Whether `tr` (or an edit with user event `event`) puts back text as it was (a rollback or undo). */
export function restoresVcsText(tr: Transaction | string): boolean {
  return typeof tr === "string"
    ? RESTORE_EVENTS.some((e) => tr === e || tr.startsWith(`${e}.`))
    : RESTORE_EVENTS.some((e) => tr.isUserEvent(e));
}

/** 0-based start lines of functions / methods in an outline (method separators). */
export function methodLines(items: readonly OutlineItem[]): number[] {
  return methodRanges(items)
    .map((range) => range.start.line)
    .sort((a, b) => a - b);
}

function methodRanges(items: readonly OutlineItem[]): OutlineItem["range"][] {
  const out: OutlineItem["range"][] = [];
  const walk = (list: readonly OutlineItem[]) => {
    for (const it of list) {
      if (it.kind === "function" || it.kind === "method" || it.kind === "constructor") out.push(it.range);
      walk(it.children);
    }
  };
  walk(items);
  return out;
}

/** The folds that hold the body of one of `methods`: the first one in a method that ends where it ends. */
function methodBodies(
  state: EditorState,
  folds: readonly BackendFold[],
  methods: readonly OutlineItem["range"][],
): Set<BackendFold> {
  const out = new Set<BackendFold>();
  const byEnd = new Map<number, BackendFold[]>();
  for (const fold of methods.length ? folds : []) {
    if (fold.kind !== "region" || fold.custom) continue;
    const same = byEnd.get(fold.endLine);
    if (same) same.push(fold);
    else byEnd.set(fold.endLine, [fold]);
  }
  for (const { start, end } of methods) {
    const inside = (byEnd.get(end.line + 1) ?? []).filter((f) => state.doc.lineAt(f.from).number > start.line);
    if (inside.length) out.add(inside.reduce((a, b) => (b.from < a.from ? b : a)));
  }
  return out;
}

/**
 * Save cleanup: trailing whitespace on touched (or all) lines except caret
 * lines, trailing blank lines at the end, and the final newline.
 */
export function saveCleanupChanges(
  state: EditorState,
  modified: ModifiedRanges,
  opts: {
    trim: boolean;
    finalNewline: boolean;
    protectLines: Set<number>;
    allLines?: boolean;
    trailingBlankLines?: boolean;
    /** The end of the text was restored from the VCS version: its blank lines and line break stay. */
    keepEnd?: boolean;
  },
): Array<{ from: number; to: number; insert?: string }> {
  const changes: Array<{ from: number; to: number; insert?: string }> = [];
  const doc = state.doc;
  let blankFrom = doc.length;
  if (opts.trailingBlankLines && !opts.keepEnd) {
    // Keep exactly one line break after the last non-blank line.
    const m = /\n[ \t\n]*$/.exec(doc.sliceString(Math.max(0, doc.length - 10_000)));
    if (m && m[0].indexOf("\n", 1) >= 0) blankFrom = doc.length - m[0].length + 1;
  }
  if (opts.trim) {
    const lines = new Set<number>();
    if (modified.all || opts.allLines) for (let n = 1; n <= doc.lines; n++) lines.add(n);
    else
      for (const [a, b] of modified.ranges) {
        const from = doc.lineAt(Math.min(a, doc.length)).number;
        const to = doc.lineAt(Math.min(b, doc.length)).number;
        for (let n = from; n <= to; n++) lines.add(n);
      }
    for (const n of [...lines].sort((x, y) => x - y)) {
      if (opts.protectLines.has(n)) continue;
      const line = doc.line(n);
      if (line.from >= blankFrom) break;
      const m = /[ \t]+$/.exec(line.text);
      if (m) changes.push({ from: line.from + m.index, to: line.to });
    }
  }
  if (blankFrom < doc.length) changes.push({ from: blankFrom, to: doc.length });
  else if (opts.finalNewline && !opts.keepEnd && doc.length > 0 && doc.sliceString(doc.length - 1) !== "\n")
    changes.push({ from: doc.length, to: doc.length, insert: "\n" });
  return changes;
}

/** The first and last line of each run of blank lines that has one of `lines` in it, in order. */
function blankRunsAt(doc: Text, lines: Iterable<number>): Array<[number, number]> {
  const blank = (n: number) => n >= 1 && n <= doc.lines && !doc.line(n).text.trim();
  const runs: Array<[number, number]> = [];
  for (const at of [...lines].sort((a, b) => a - b)) {
    if (!blank(at) || at <= (runs.at(-1)?.[1] ?? 0)) continue;
    let [first, last] = [at, at];
    while (blank(first - 1)) first--;
    while (blank(last + 1)) last++;
    runs.push([first, last]);
  }
  return runs;
}

export class DocModel {
  doc: DocId;
  /** File path, or the URI of a virtual (read-only, language-server provided) document. */
  path: string;
  /** Every spelling of the path the document is open under (a symlink gives a file two), `path` included. */
  readonly paths = new Set<string>();
  readonly virtual: boolean;
  readonly sync: DocSync;
  /** `sync.localText` as search results last followed it. */
  private resultsText: Text;
  readonly slots = new Set<EditorSlot>();
  /** Views outside the tab system sharing this document (e.g. the editable side of a diff). */
  readonly attachments = new Set<DocAttachmentTarget>();
  readonly modified = new ModifiedRanges();
  /** The end of the text was last changed by a rollback to the VCS version (see [`restoresVcsText`]). */
  private endRestored = false;
  info: LanguageInfo | undefined;
  /** Effective `.editorconfig` properties at open time. */
  editorconfig: EditorConfigProps | null = null;
  desc: LanguageDescription | null;
  language: LanguageSupport | null;
  private large: boolean;
  private openedLarge: boolean;
  /** Distinguishes explicit backend `large: false` from omitted `large` on open. */
  private openedOverLimit: boolean;
  private overInsightLimit: boolean;
  private overHeavyLimit: boolean;
  /** The backend's mode for this file over its language's (an Angular project's templates). */
  private ownUiMode: string | null;
  lastFocused: EditorSlot | null = null;
  /** Bumped by every change (local or remote). */
  changeCounter = 0;
  closed = false;
  /**
   * Tab moved to an auxiliary editor window that already holds this document:
   * release must drop the local model and backend ref without autosave / keep-dirty.
   */
  handoffRelease = false;
  private ownerGeneration = 0;
  /** Opens under another spelling of the path whose caller has not attached yet (see `acquire`). */
  joining = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  /** Re-ask timer for a plugin syntax provider that answered empty (see `refresh`). */
  private highlightsRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private highlightRetries = 0;
  private saving: Promise<void> = Promise.resolve();
  private backendDirty: DocDirtyEvent | null = null;
  /** The file itself is read-only, whether or not it is a library source. */
  private fileReadOnly: boolean;
  /** It was a linked module's file when last judged: only a change of that makes it read-only or editable. */
  private moduleFile: boolean;
  /** It became a library source, but stays editable until its unsaved edits are saved. */
  private lockWhenSaved = false;
  /** `isLibrarySource` when the editors' contributions were last configured for it. */
  private librarySource: boolean;
  /** The project it was opened in. */
  private readonly projectRoot = useProject.getState().project?.root;
  private meta: DocMeta;

  constructor(
    readonly manager: DocumentManager,
    info: DocumentInfo,
  ) {
    this.doc = info.id;
    this.path = info.path;
    this.virtual = !!info.uri && !isUntitledUri(info.path);
    this.info = languageInfo(info.language);
    this.editorconfig = info.editorconfig ?? null;
    this.openedLarge = !!info.large;
    this.overInsightLimit = stringExceedsByteLimit(info.text, this.maxCodeInsightBytes());
    this.openedOverLimit = info.large === false && this.overInsightLimit;
    this.overHeavyLimit = info.text.length > HEAVY_LIMIT;
    this.large = info.large ?? this.overInsightLimit;
    // The document's own mode (an Angular project's templates) wins over the language's.
    this.ownUiMode = info.uiMode ?? null;
    const uiMode = this.ownUiMode ?? this.info?.uiMode ?? null;
    this.desc = this.large ? null : findLanguageDescription(uiMode, info.path);
    this.language = loadedSupport(this.desc);
    this.fileReadOnly = info.readOnly;
    this.moduleFile = !this.virtual && isModuleFile(info.path);
    this.librarySource = isLibrarySource({ path: info.path, virtual: this.virtual });
    this.meta = {
      doc: info.id,
      path: info.path,
      language: info.language,
      uiMode: uiMode ?? this.desc?.name ?? null,
      encoding: info.encoding,
      hasBom: info.hasBom,
      lineEnding: info.lineEnding,
      // Library sources (External Libraries) open read-only, like IDEA's.
      readOnly: info.readOnly || (!this.virtual && isLibraryPath(info.path)),
      dirty: info.dirty,
      canReloadEncoding: info.canReloadEncoding,
      banner: bannerFor(info, this.large),
      indent: { tabSize: 4, insertSpaces: true },
    };
    this.detectedIndent = info.readOnly && !info.text.length ? null : detectIndent(info.text.slice(0, 200_000));
    this.meta.indent = this.effectiveIndent();
    this.sync = new DocSync(
      info.version,
      info.text,
      {
        edit: (base, changes) => manager.backend.edit(this.doc, base, changes),
        snapshot: () => manager.backend.snapshot(this.doc),
      },
      {
        applyRemote: (cs, grouped) => this.applyRemote(cs, grouped),
        onLocalCommitted: (baseVersion, version, changes) => {
          const eventChanges: Array<{ from: number; to: number; insert: string }> = [];
          changes.iterChanges((from, to, _fromB, _toB, inserted) => {
            eventChanges.push({ from, to, insert: inserted.toString() });
          });
          _emitEditorEvent({
            type: "docChanged",
            doc: this.doc,
            path: this.path,
            baseVersion,
            version,
            changes: eventChanges,
          });
        },
        onSynced: () => this.applyBackendClean(),
        keepLocalOnResync: () => isUntitledUri(this.path),
        onDiscarded: (reason) => {
          logError(`document ${this.path}: unsaved edits replaced by the file's content`, reason);
          manager.notify({
            level: "warning",
            title: "Editor resynchronised",
            body: tx`Some unsaved edits to ${this.path} could not be applied and were replaced by the file's current content.`,
          });
        },
        onError: (e) => logError(`document ${this.path}: sync error`, e),
      },
      manager.scheduler,
    );
    this.resultsText = this.sync.localText;
  }

  getMeta(): DocMeta {
    return this.meta;
  }

  setMeta(patch: Partial<DocMeta>) {
    this.meta = { ...this.meta, ...patch };
    if (!this.closed && this.paths.size) useDocMeta.setState(this.perPath(this.meta));
  }

  private perPath<T>(value: T): Record<string, T> {
    return Object.fromEntries([...this.paths].map((path) => [path, value]));
  }

  /** The document is also open under `path`, another spelling of its path. */
  addPath(path: string) {
    if (this.paths.has(path)) return;
    this.paths.add(path);
    // These have no text, or not the file's.
    if (this.meta.banner !== "binary" && this.meta.banner !== "tooLarge") markedFileOpened(path, this.sync.localText);
    useDocMeta.setState({ [path]: this.meta });
    if (path === this.path) return;
    const outline = useOutline.getState()[this.path];
    if (outline) useOutline.setState({ [path]: outline });
  }

  resume(info: DocumentInfo) {
    const changed = this.doc !== info.id;
    this.doc = info.id;
    this.backendDirty = null;
    this.setMeta({ doc: info.id, encoding: info.encoding, hasBom: info.hasBom, lineEnding: info.lineEnding });
    this.onBackendReadOnly(info.readOnly);
    if (changed) for (const slot of this.slots) slot.syncContributions(true);
    const prevOverLimit = this.overInsightLimit;
    this.sync.resume(info);
    const limit = this.maxCodeInsightBytes();
    const rebasedOverLimit = this.sync.utf8Bytes > limit;
    if (info.large && !stringExceedsByteLimit(info.text, limit) && this.sync.localText.length === info.text.length) {
      this.overInsightLimit = rebasedOverLimit;
      this.openedLarge = true;
      this.setLarge(true);
    } else {
      this.openedLarge = !!info.large && rebasedOverLimit;
      this.openedOverLimit = info.large === false && rebasedOverLimit;
      this.syncSizeLimits(prevOverLimit);
    }
    this.onBackendDirty({ type: "docDirty", doc: info.id, version: info.version, dirty: info.dirty });
    this.scheduleRefresh(0);
  }

  onBackendDirty(event: DocDirtyEvent) {
    if (this.backendDirty && event.version < this.backendDirty.version) return;
    this.backendDirty = event;
    if (event.dirty) {
      if (!this.meta.dirty) this.setMeta({ dirty: true });
    } else this.applyBackendClean();
  }

  /** The file was made read-only or writable outside the IDE. */
  onBackendReadOnly(readOnly: boolean) {
    // Library sources stay read-only, as when they open.
    this.setReadOnly(readOnly || (!this.virtual && isLibraryPath(this.path)), readOnly);
  }

  /** Follows the file into or out of a linked module's own; any other document stays as the user has it. */
  syncReadOnly() {
    if (this.closed || this.virtual) return;
    const moduleFile = isModuleFile(this.path);
    if (moduleFile === this.moduleFile) return;
    this.moduleFile = moduleFile;
    const library = isLibraryPath(this.path);
    const readOnly = this.fileReadOnly || library;
    const { banner, dirty } = this.meta;
    // Unsaved edits could not be saved from a read-only document.
    this.lockWhenSaved = readOnly && !this.meta.readOnly && (dirty || !this.sync.idle);
    if (this.lockWhenSaved) return;
    if (readOnly !== this.meta.readOnly) this.setReadOnly(readOnly, this.fileReadOnly);
    else if (readOnly && (banner === null || banner === "readOnly")) {
      const next = library ? null : "readOnly";
      if (next !== banner) this.setMeta({ banner: next });
    }
  }

  /** The library roots or the project's roots changed: a file in a module linked to the project follows. */
  libraryChanged() {
    if (this.closed || this.virtual) return;
    const wasReadOnly = this.meta.readOnly;
    if (inLinkedModule(this.path)) this.syncReadOnly();
    // Setting it read-only or editable has configured them.
    if (this.librarySourceChanged() && wasReadOnly === this.meta.readOnly)
      for (const slot of this.slots) slot.syncContributions(true);
  }

  /** Whether the file became a library source, or stopped being one, since this was last asked. */
  private librarySourceChanged(): boolean {
    // Another project is open now: this document is about to be released.
    if (useProject.getState().project?.root !== this.projectRoot) return false;
    // A linked module's file stays as it is while the libraries are listed again, or once the module is unlinked.
    if (this.moduleFile && !inLinkedModule(this.path)) return false;
    const source = isLibrarySource({ path: this.path, virtual: this.virtual });
    const changed = source !== this.librarySource;
    this.librarySource = source;
    return changed;
  }

  private applyBackendClean() {
    const event = this.backendDirty;
    if (event && !event.dirty) this.markClean(event.version);
  }

  private markClean(version: number) {
    // A clean event can arrive before an edit acknowledgement or after a newer edit.
    if (!this.meta.dirty || !this.sync.idle || this.sync.serverVersion !== version) return;
    this.modified.saved();
    this.setMeta({ dirty: false });
    if (this.lockWhenSaved) this.onBackendReadOnly(this.fileReadOnly);
  }

  ctx(): EditorDocContext {
    return {
      doc: this.doc,
      path: this.path,
      language: this.meta.language,
      uiMode: this.meta.uiMode,
      readOnly: this.meta.readOnly,
      ...(this.large ? { large: true } : {}),
      ...(this.virtual ? { virtual: true } : {}),
    };
  }

  settings(): EditorSettings | undefined {
    return this.manager.settings()?.editor;
  }

  private takeOwnership() {
    this.ownerGeneration++;
    this.handoffRelease = false;
  }

  /** A new view can open and close again while an earlier release waits for edits to sync. */
  releaseGuard() {
    const generation = this.ownerGeneration;
    return () => generation === this.ownerGeneration && !this.closed && !this.inUse();
  }

  addSlot(slot: EditorSlot) {
    this.takeOwnership();
    this.slots.add(slot);
    // An attachment can load and refresh the document before its first editor opens.
    if (this.meta.language === "go" && this.slots.size === 1 && !this.initialFolds) this.scheduleRefresh(0);
    if (this.highlights?.counter === this.changeCounter)
      slot.reconfigure([setSyntaxHighlights.of(this.highlights.value)]);
    if (this.scriptRanges?.counter === this.changeCounter)
      slot.reconfigure([setScriptRanges.of(this.scriptRanges.value)]);
  }

  removeSlot(slot: EditorSlot) {
    if (this.slots.size === 1)
      for (const attachment of this.attachments) attachment.adoptHistory?.(slot.currentState());
    this.slots.delete(slot);
    if (this.lastFocused === slot) this.lastFocused = null;
    if (!this.inUse()) this.manager.release(this);
    // The handoff covered only the tab that moved: while another tab or attached view still shows
    // the document, its later release saves or keeps the changes as usual.
    else this.handoffRelease = false;
  }

  attach(target: DocAttachmentTarget) {
    this.takeOwnership();
    this.attachments.add(target);
  }

  detach(target: DocAttachmentTarget) {
    this.attachments.delete(target);
    if (!this.inUse()) this.manager.release(this);
  }

  /** Shown by a tab or an attached view, or handed to one by an open under another spelling. */
  inUse(): boolean {
    return this.slots.size > 0 || this.attachments.size > 0 || this.joining > 0;
  }

  /** The slot to apply programmatic edits through. */
  primarySlot(): EditorSlot | null {
    if (this.lastFocused && this.slots.has(this.lastFocused)) return this.lastFocused;
    for (const s of this.slots) if (s.view) return s;
    return this.slots.values().next().value ?? null;
  }

  /**
   * `restored`: the changes put back text from the VCS version ([`restoresVcsText`]). `ofReload`: they undo or redo a
   * reload from disk.
   */
  onLocal(changes: ChangeSet, origin: EditorSlot | DocAttachmentTarget, restored = false, ofReload = false) {
    // Dirty first: whatever fails below (stale touched-range coordinates, a reused model whose
    // transport disagrees), the edit must still be saveable — a false `dirty` turns save(),
    // Save All, the autosave on close and the close prompt into silent no-ops.
    if (!this.meta.dirty) this.setMeta({ dirty: true });
    const prevOverLimit = this.overInsightLimit;
    this.sync.local(changes);
    let end = false;
    const { length } = changes;
    changes.iterChangedRanges((_fromA, toA) => {
      if (toA === length) end = true;
    });
    if (end) this.endRestored = restored;
    this.changeCounter++;
    for (const s of this.slots)
      if (s !== origin) s.applyExternal(changes, [mirroredChange.of(true), Transaction.addToHistory.of(false)]);
    for (const a of this.attachments)
      if (a !== origin) a.applyExternal(changes, [mirroredChange.of(true), Transaction.addToHistory.of(false)]);
    this.moveResults(changes);
    markedFileChanged(this.paths, changes, this.resultsText, ofReload);
    this.syncSizeLimits(prevOverLimit);
    try {
      if (restored) this.modified.restore(changes);
      else this.modified.add(changes);
    } catch (e) {
      // The ranges only decide which lines save-time whitespace trimming touches.
      console.warn(`document ${this.path}: touched ranges dropped`, e);
      this.modified.clear();
      this.modified.all = true;
    }
    this.scheduleRefresh();
  }

  private moveResults(changes: ChangeSet, reloaded = false) {
    const before = this.resultsText;
    this.resultsText = this.sync.localText;
    const read = { id: this.doc, version: this.sync.changedFrom };
    moveResults(this.paths, before, changes, this.resultsText, read, reloaded);
  }

  private applyRemote(cs: ChangeSet, grouped = false) {
    // What another program writes into the saved file is not the user's to tidy.
    if (!this.meta.dirty) this.modified.clear();
    this.modified.map(cs);
    this.changeCounter++;
    const prevOverLimit = this.overInsightLimit;
    const primary = this.primarySlot();
    const annotations = (undoable: boolean) => [
      remoteChange.of(true),
      Transaction.addToHistory.of(undoable),
      // Its own Undo step: an edit right after it is not part of the reload.
      isolateHistory.of("full"),
    ];
    for (const s of this.slots) s.applyExternal(cs, annotations(!grouped && s === primary));
    // Without a tab, the first attached view keeps backend edits (Replace in Files…) undoable.
    let first = !grouped && !primary;
    for (const a of this.attachments) {
      a.applyExternal(cs, annotations(first));
      first = false;
    }
    this.moveResults(cs, true);
    markedFileChanged(this.paths, cs, this.resultsText, true);
    this.syncSizeLimits(prevOverLimit);
    this.scheduleRefresh();
  }

  /**
   * The backend detected another language (Settings › File Types, Override File
   * Type) or mode (`angular.json` created or removed).
   */
  setLanguage(language: string, ownUiMode: string | null = null) {
    if (this.closed || (language === this.meta.language && ownUiMode === this.ownUiMode)) return;
    this.applyLanguage(language, ownUiMode);
  }

  /** The definition of a custom file type changed: the document of that type gets its new mode. */
  customFileTypesChanged() {
    if (!this.closed && isCustomFileType(this.meta.language)) this.applyLanguage(this.meta.language, this.ownUiMode);
  }

  private applyLanguage(language: string, ownUiMode: string | null) {
    this.info = languageInfo(language);
    this.ownUiMode = ownUiMode;
    const uiMode = ownUiMode ?? this.info?.uiMode ?? null;
    this.desc = this.large ? null : findLanguageDescription(uiMode, this.path);
    this.language = loadedSupport(this.desc);
    this.highlights = null;
    this.scriptRanges = null;
    this.highlightRetries = 0;
    this.setMeta({ language, uiMode: uiMode ?? this.desc?.name ?? null });
    for (const s of this.slots) {
      s.reconfigure([compartments.language.reconfigure(this.language ?? [])]);
      s.syncContributions(true);
    }
    this.applySettings();
    if (this.desc && !this.language) void this.loadLanguage();
    this.scheduleRefresh(0);
  }

  async loadLanguage() {
    const desc = this.desc;
    if (!desc) return;
    const support = await loadSupport(desc);
    if (!support || this.closed || this.large || this.desc !== desc || this.language === support) return;
    this.language = support;
    for (const s of this.slots) s.reconfigure([compartments.language.reconfigure(support)]);
  }

  /** Per-file indentation chosen from the status bar; wins over settings until the file is closed. */
  indentOverride: { tabSize: number; insertSpaces: boolean } | null = null;
  /** Indentation detected in the file's text at open time and after Reformat Code. */
  detectedIndent: { insertSpaces: boolean; size?: number } | null = null;
  /** Last tree-sitter highlighting, for slots opened before the next refresh. */
  private highlights: { counter: number; value: SyntaxHighlights } | null = null;
  private scriptRanges: { counter: number; value: number[] } | null = null;
  /** Fold-by-default has been applied (first folding ranges of the document). */
  private initialFolds = false;
  /** Signature of settings that require contributions to be rebuilt. */
  private contributionPrefs = "";

  effectiveIndent() {
    return this.indentOverride ?? effectiveIndent(this.settings(), this.info, this.editorconfig, this.detectedIndent);
  }

  /**
   * Indentation explicit reformat requests use (`formatIndentFacet`): the Code Style
   * (EditorConfig included) without the file's detected indents, as in IDEA, where
   * detection only affects editing. Otherwise a file indented differently from the
   * Code Style reformats to its own indent and other files to the Code Style's.
   * An indent chosen for this file in the status bar still applies.
   */
  formatIndent(): EffectiveIndent {
    if (this.indentOverride) return { ...this.indentOverride, chosen: true };
    return effectiveIndent(this.settings(), this.info, this.editorconfig, null);
  }

  /**
   * Detects the indents again after Reformat Code or Convert Indents rewrote them:
   * tabs written by them then render at the Code Style tab size and new lines indent
   * like them, instead of following the indents detected at open time.
   */
  redetectIndent() {
    const detected = detectIndent(this.sync.localText.sliceString(0, 200_000));
    const current = this.detectedIndent;
    if (detected?.insertSpaces === current?.insertSpaces && detected?.size === current?.size) return;
    this.detectedIndent = detected;
    this.applySettings();
  }

  /** Soft wraps toggled for this file (wins over settings until the file is closed). */
  softWrapOverride: boolean | null = null;

  softWrapOn(): boolean {
    const editor = this.settings();
    return this.softWrapOverride ?? softWrapActive(editor?.softWrap, prefsOf(editor), this.path);
  }

  toggleSoftWrap() {
    this.softWrapOverride = !this.softWrapOn();
    this.applySettings();
  }

  /** Rendered doc comments toggled for this file (wins over settings until the file is closed). */
  renderedDocsOverride: boolean | null = null;

  renderedDocsOn(): boolean {
    return this.renderedDocsOverride ?? prefsOf(this.settings()).appearance.renderDocComments;
  }

  toggleRenderedDocs() {
    this.renderedDocsOverride = !this.renderedDocsOn();
    this.applySettings();
  }

  /** The file's language id. */
  get languageId(): string {
    return this.meta.language;
  }

  setIndent(indent: { tabSize: number; insertSpaces: boolean }) {
    this.indentOverride = indent;
    this.applySettings();
  }

  /** Re-applies settings-derived compartments (settings changed). */
  applySettings() {
    const editor = this.settings();
    const indent = this.effectiveIndent();
    this.setMeta({ indent });
    const effects = [
      compartments.indent.reconfigure(indentExtension(indent, this.formatIndent())),
      compartments.wrap.reconfigure(wrapExtension(editor, this.path, this.softWrapOverride)),
      compartments.sticky.reconfigure(stickyExtension(editor, this.meta.language)),
      compartments.font.reconfigure(fontExtension(editor)),
      compartments.comments.reconfigure(commentTokens(this.info, this.meta.language, this.path)),
      compartments.folding.reconfigure(foldingFor(editor)),
      compartments.caret.reconfigure(caretFor(editor)),
      compartments.distractionFree.reconfigure(distractionFreeExtension(editor)),
    ];
    // LSP contributions read completion / hover timings when they are built.
    const p = prefsOf(editor);
    const sig = JSON.stringify([p.codeEditing.quickDocDelay, p.completion.autoPopup]);
    // The Project Structure settings mark the Excluded folders.
    const sourceChanged = this.librarySourceChanged();
    const rebuild = sourceChanged || (!!this.contributionPrefs && sig !== this.contributionPrefs);
    this.contributionPrefs = sig;
    for (const s of this.slots) {
      s.reconfigure([
        ...effects,
        ...appearanceEffects({
          settings: editor,
          path: this.path,
          info: this.info,
          readOnly: this.meta.readOnly,
          docLength: this.sync.localText.length,
          appearanceOverride: s.currentState().field(localAppearanceField, false),
          renderedDocsOverride: this.renderedDocsOverride,
        }),
      ]);
      if (rebuild) s.syncContributions(true);
    }
  }

  setReadOnly(readOnly: boolean, file = readOnly) {
    this.fileReadOnly = file;
    this.lockWhenSaved = false;
    if (readOnly === this.meta.readOnly) return;
    const banner = this.meta.banner;
    this.setMeta({
      readOnly,
      banner: readOnly
        ? (banner ?? (this.virtual || isLibraryPath(this.path) ? null : "readOnly"))
        : banner === "readOnly"
          ? null
          : banner,
    });
    for (const s of this.slots) {
      s.reconfigure([
        compartments.readOnly.reconfigure(readOnlyExtension(readOnly)),
        compartments.prefs.reconfigure(
          prefsFor({
            settings: this.settings(),
            path: this.path,
            info: this.info,
            readOnly,
            renderedDocsOverride: this.renderedDocsOverride,
            appearanceOverride: s.currentState().field(localAppearanceField, false),
          }),
        ),
      ]);
      s.syncContributions(true);
    }
  }

  private maxCodeInsightBytes(): number {
    return prefsOf(this.settings()).maxCodeInsightFileSizeMb * 1024 * 1024;
  }

  private syncSizeLimits(prevOverLimit: boolean) {
    const doc = this.sync.localText;
    const overHeavy = doc.length > HEAVY_LIMIT;
    if (overHeavy !== this.overHeavyLimit) {
      this.overHeavyLimit = overHeavy;
      this.setHeavy();
    }
    const overLimit = this.sync.utf8Bytes > this.maxCodeInsightBytes();
    this.overInsightLimit = overLimit;
    if (!this.large && overLimit && (!this.openedOverLimit || !prevOverLimit)) {
      this.setLarge(true);
    } else if (this.large && !overLimit && (prevOverLimit || !this.openedLarge)) {
      this.setLarge(false);
    }
  }

  private setLarge(large: boolean) {
    if (this.closed || large === this.large || this.meta.banner === "binary" || this.meta.banner === "tooLarge") return;
    this.large = large;
    const banner: Banner = large
      ? this.virtual
        ? this.meta.banner
        : "codeInsightDisabled"
      : this.meta.banner === "codeInsightDisabled"
        ? this.meta.readOnly && !this.virtual && !isLibraryPath(this.path)
          ? "readOnly"
          : null
        : this.meta.banner;
    if (large) {
      clearTimeout(this.refreshTimer);
      this.desc = null;
      this.language = null;
      this.highlights = null;
      this.scriptRanges = null;
      if (!this.closed && this.paths.size) useOutline.setState(this.perPath([]));
      this.setMeta({ banner });
      for (const s of this.slots) {
        s.reconfigure([
          compartments.language.reconfigure([]),
          setSyntaxHighlights.of({ kinds: [], data: [] }),
          setScriptRanges.of([]),
          setBackendFolds.of([]),
          setMethodLines.of([]),
        ]);
        s.syncContributions(true);
      }
      return;
    }
    const uiMode = this.ownUiMode ?? this.info?.uiMode ?? null;
    this.desc = findLanguageDescription(uiMode, this.path);
    this.language = loadedSupport(this.desc);
    this.setMeta({ banner });
    for (const s of this.slots) {
      s.reconfigure([compartments.language.reconfigure(this.language ?? [])]);
      s.syncContributions(true);
    }
    if (this.desc && !this.language) void this.loadLanguage();
    this.scheduleRefresh(0);
  }

  setHeavy() {
    const len = this.sync.localText.length;
    for (const s of this.slots)
      s.reconfigure([
        compartments.heavy.reconfigure(
          heavyExtension(len, this.settings(), s.currentState().field(localAppearanceField, false)),
        ),
      ]);
  }

  // --- background refresh (folding ranges, outline) -------------------------

  scheduleRefresh(delay = REFRESH_DELAY) {
    if (this.large || this.meta.banner === "binary") return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), delay);
  }

  private async refresh() {
    if (this.closed || this.large) return;
    await this.sync.whenIdle();
    if (this.closed || this.large) return;
    const counter = this.changeCounter;
    const backend = this.manager.backend;
    const [folds, outline, highlights, , scriptRanges] = await Promise.allSettled([
      backend.folding(this.doc),
      backend.outline(this.doc),
      !this.desc || GRAMMAR_SUPPLEMENTED.has(this.meta.language) ? backend.highlights(this.doc) : null,
      // Compact folds render the original statement with the Go syntax mode.
      this.meta.language === "go" && !this.initialFolds ? this.loadLanguage() : null,
      SCRIPT_RANGE_LANGUAGES.has(this.meta.language) ? backend.scriptRanges(this.doc) : null,
    ]);
    if (this.closed || this.large) return;
    if (counter !== this.changeCounter) {
      this.scheduleRefresh();
      return;
    }
    if (folds.status === "fulfilled") {
      for (const s of this.slots) s.reconfigure([setBackendFolds.of(folds.value)]);
      if (!this.initialFolds && this.slots.size) {
        this.initialFolds = true;
        this.foldByDefault(outline.status === "fulfilled" ? outline.value : []);
      }
    }
    if (highlights.status === "fulfilled" && highlights.value) {
      this.highlights = { counter, value: highlights.value };
      for (const s of this.slots) s.reconfigure([setSyntaxHighlights.of(highlights.value)]);
      if (highlights.value.data.length) this.highlightRetries = 0;
      // A plugin language whose syntax provider did not answer yet (the plugin is not
      // installed/usable, e.g. behind a cold start or a remote sync): the empty answer
      // must not stick until the next edit, so re-ask a few times.
      else if (!this.desc) this.scheduleHighlightsRetry();
    }
    if (scriptRanges.status === "fulfilled" && scriptRanges.value) {
      this.scriptRanges = { counter, value: scriptRanges.value };
      for (const s of this.slots) s.reconfigure([setScriptRanges.of(scriptRanges.value)]);
    }
    if (outline.status === "fulfilled") {
      useOutline.setState(this.perPath(outline.value));
      const lines = methodLines(outline.value);
      for (const s of this.slots) s.reconfigure([setMethodLines.of(lines)]);
    }
  }

  /** Re-asks the backend for highlights when a plugin syntax provider missed the last ask. */
  private scheduleHighlightsRetry() {
    if (this.closed || this.highlightRetries >= HIGHLIGHTS_RETRY_MAX) return;
    this.highlightRetries++;
    clearTimeout(this.highlightsRetryTimer);
    this.highlightsRetryTimer = setTimeout(() => void this.recheckHighlights(), HIGHLIGHTS_RETRY_DELAY);
  }

  /** Only the highlights ask, outside the debounced refresh: a provider that is installing answers late. */
  private async recheckHighlights() {
    if (this.closed) return;
    const counter = this.changeCounter;
    const value = await this.manager.backend.highlights(this.doc).catch(() => null);
    if (this.closed || counter !== this.changeCounter || !value) return;
    this.highlights = { counter, value };
    for (const s of this.slots) s.reconfigure([setSyntaxHighlights.of(value)]);
    if (value.data.length) this.highlightRetries = 0;
    else this.scheduleHighlightsRetry();
  }

  /** Code Folding › "Fold by default". */
  private foldByDefault(outline: readonly OutlineItem[]) {
    const settings = this.settings();
    const f = prefsOf(settings).folding;
    if (!f.fileHeader && !f.imports && !f.docComments && !f.methodBodies && !f.goShortBlocks) return;
    const margin = hardWrapAt(settings, this.info);
    const methods = f.methodBodies ? methodRanges(outline) : [];
    for (const s of this.slots) {
      const state = s.currentState();
      const folds = state.field(backendFolds, false) ?? [];
      if (!folds.length) continue;
      const info = this.info;
      const head = state.selection.main.head;
      const firstCode = firstCodeLine(state);
      const bodies = methodBodies(state, folds, methods);
      const chosen = folds.filter((r) => {
        if (r.kind === "imports") return f.imports;
        if (r.kind === "compact")
          return (
            f.goShortBlocks &&
            !state.selection.ranges.some(({ from, to }) => r.from < to && from < r.to) &&
            compactFoldFits(state, r, margin)
          );
        // The body the caret was opened in stays unfolded.
        if (bodies.has(r)) return !state.selection.ranges.some(({ from, to }) => r.from < to && from <= r.to);
        if (r.kind !== "comment") return false;
        // A file header must sit at the top AND start with a comment token.
        // Keeping the position check keeps ordinary doc comments further down
        // under "documentation comments"; the token check keeps a Python module
        // docstring (which opens with quotes) out of the file-header toggle.
        return isHeaderComment(state, r, firstCode, info) ? f.fileHeader : f.docComments;
      });
      const effects: StateEffect<unknown>[] = chosen.map((r) => foldEffect.of({ from: r.from, to: r.to }));
      // Folding the header / imports shifts everything below: keep a navigation
      // target (caret revealed on open) in view, and a reopened file where it was.
      if (effects.length && head > 0 && !chosen.some((r) => r.from < head && head <= r.to))
        effects.push(s.keepRestoredScroll(head) ?? EditorView.scrollIntoView(head, { y: "center" }));
      if (effects.length) s.reconfigure(effects);
    }
  }

  // --- saving -----------------------------------------------------------------

  /**
   * `timed`: a save a timer makes while the user may be typing. Like autosave it leaves a file changed on
   * disk alone. It also leaves the blank lines the caret is among, which without their indent send ↑ and ↓ to
   * the start of the line. The next save with something to write tidies them once the caret is elsewhere; a
   * saved file is never edited just to tidy it.
   *
   * `keepDiskChanges`: like autosave, leave a file changed on disk since this buffer was edited alone,
   * and resolve `false` instead of writing it.
   */
  save(reason: "explicit", opts: { keepDiskChanges: true }): Promise<boolean>;
  /** Resolves with the path written, or nothing when nothing was written (a no-op or a failure). */
  save(reason: "explicit" | "auto" | "exact" | "timed"): Promise<string | undefined>;
  save(
    reason: "explicit" | "auto" | "exact" | "timed",
    opts?: { keepDiskChanges?: boolean },
  ): Promise<boolean | string | undefined> {
    const run = async (): Promise<string | undefined | false> => {
      // `dirty` can lag behind the buffer: a dropped backend event or a reused model. Only a buffer
      // with nothing left to send is a real no-op — otherwise Ctrl+S would silently write nothing.
      if (this.closed || this.meta.readOnly || (!this.meta.dirty && this.sync.idle)) return;
      if (usePhoneRecovery.getState().current) {
        if (reason === "auto") return;
        throw new Error(tx("Server disconnected"));
      }
      const slot = this.primarySlot();
      if (reason === "explicit" || reason === "timed") {
        for (const p of _saveParticipants()) {
          try {
            // oxlint-disable-next-line no-await-in-loop -- participants run in priority order and may edit the document; each must see earlier edits
            await p.beforeSave(this.ctx(), slot?.handle ?? null, "explicit");
          } catch (e) {
            console.warn(`save participant ${p.id} failed`, e);
          }
        }
      }
      const files: FileSettings | undefined = this.manager.settings()?.files;
      this.modified.leave([]);
      if (slot && !this.closed && reason !== "exact") {
        const state = slot.currentState();
        const protectLines = new Set<number>();
        // Like IDEA's "keep trailing spaces on caret line": never strip under a visible caret.
        for (const s of this.slots) {
          if (!s.view) continue;
          const st = s.currentState();
          for (const r of st.selection.ranges) protectLines.add(st.doc.lineAt(r.head).number);
        }
        const g = prefsOf(this.settings()).general;
        const blankRuns = reason === "timed" && g.keepTrailingOnCaretLine ? blankRunsAt(state.doc, protectLines) : [];
        for (const [first, last] of blankRuns) for (let n = first; n <= last; n++) protectLines.add(n);
        this.modified.leave(blankRuns.map(([first, last]) => [state.doc.line(first).from, state.doc.line(last).to]));
        const ec = prefsOf(this.settings()).codeStyle.editorconfig ? this.editorconfig : null;
        const changes = saveCleanupChanges(state, this.modified, {
          trim: ec?.trimTrailingWhitespace ?? files?.trimTrailingWhitespace ?? true,
          finalNewline: ec?.insertFinalNewline ?? files?.ensureFinalNewline ?? false,
          protectLines: g.keepTrailingOnCaretLine ? protectLines : new Set(),
          allLines: g.stripTrailingScope === "all",
          trailingBlankLines: g.removeTrailingBlankLines && !blankRuns.some(([, last]) => last === state.doc.lines),
          keepEnd: this.endRestored,
        });
        if (changes.length) slot.dispatchLocal({ changes, ...saveCleanupTransactionOptions(state) });
      }
      const draft = isUntitledUri(this.path);
      const synced = draft ? await this.sync.flushDraft() : await this.sync.whenIdle();
      if (this.closed) return;
      if (draft) {
        // An untitled buffer has no path to write to: autosave is a no-op and
        // an explicit save asks for one (Save As re-points the buffer, or stays
        // dirty on Cancel).
        if (reason === "auto") return;
        if (!synced) throw new Error(tx("Untitled files were not saved"));
        await this.manager.saveAs(this);
        return isUntitledUri(this.path) ? undefined : this.path;
      }
      if (usePhoneRecovery.getState().current) {
        if (reason === "auto") return;
        throw new Error(tx("Server disconnected"));
      }
      const backend = this.manager.backend;
      const version = this.sync.serverVersion;
      const observedDirty = this.backendDirty;
      // Autosave never overwrites external changes made after the buffer was edited.
      if ((reason === "auto" || reason === "timed" || opts?.keepDiskChanges) && backend.autosave) {
        if (!(await backend.autosave(this.doc))) return false;
      } else await backend.save(this.doc);
      // The reply does not identify what was saved. It only confirms the version
      // we sent if the buffer and the observed backend dirty state haven't moved on.
      if (this.backendDirty === observedDirty && (!observedDirty || observedDirty.version <= version))
        this.markClean(version);
      _emitEditorEvent({ type: "docSaved", doc: this.doc, path: this.path });
      return this.path;
    };
    const saved = this.saving.then(run, run);
    this.saving = saved.then(
      () => {},
      () => {},
    );
    if (opts?.keepDiskChanges) return saved.then((written) => written !== false) as Promise<boolean>;
    return saved as Promise<string | undefined>;
  }

  /** Save As turned this untitled buffer into the file `info` points at. */
  retarget(info: DocumentInfo) {
    const old = [...this.paths];
    const previous = this.path;
    if (!this.backendDirty?.dirty || this.backendDirty.version < info.version) this.markClean(info.version);
    this.path = info.path;
    this.paths.clear();
    this.paths.add(info.path);
    for (const path of old) markedFileClosed(path);
    markedFileOpened(info.path, this.sync.localText);
    this.info = languageInfo(info.language);
    this.editorconfig = info.editorconfig ?? null;
    this.meta = {
      ...this.meta,
      path: info.path,
      language: info.language,
      encoding: info.encoding,
      hasBom: info.hasBom,
      lineEnding: info.lineEnding,
      canReloadEncoding: info.canReloadEncoding,
    };
    useDocMeta.setState((s) => {
      const next = { ...s };
      for (const path of old) delete next[path];
      next[info.path] = this.meta;
      return next;
    }, true);
    useOutline.setState((s) => {
      const next = { ...s };
      const outline = next[previous];
      for (const path of old) delete next[path];
      if (outline) next[info.path] = outline;
      return next;
    }, true);
    // Save As keeps the views mounted. Publish their new paths together, including
    // the active handle that the native window title follows.
    useEditorRegistry.setState(({ editors, active }) => {
      const next = new Set(editors);
      for (const slot of this.slots) {
        const old = slot.handle;
        if (!old) continue;
        slot.handle = { ...old, ctx: this.ctx(), tabPath: undefined };
        next.delete(old);
        next.add(slot.handle);
        if (active === old) active = slot.handle;
      }
      return { editors: next, active };
    });
    _emitEditorEvent({ type: "docSaved", doc: this.doc, path: this.path });
  }

  dispose() {
    this.closed = true;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.highlightsRetryTimer);
    this.sync.dispose();
  }
}

export interface ManagerHost {
  settings(): Settings | null | undefined;
  notify(n: { level: "info" | "warning" | "error"; title: string; body?: string }): void;
  /**
   * An untitled buffer's explicit save: asks for a path, writes the buffer
   * there and re-points the model. `false` = cancelled or failed.
   */
  saveAs?(model: DocModel): Promise<boolean>;
}

/** An event that arrived while a document was opening, applied to its model once registered. */
type OpeningEvent = { doc: DocId; version: number | null; apply: (model: DocModel) => void };

export class DocumentManager {
  readonly workspaceHistory = new WorkspaceHistory(
    async () => {
      await Promise.all([...this.byId.values()].map((m) => m.sync.whenIdle()));
    },
    (n) => this.notify(n),
  );
  /** Every spelling of an open document's path; a file open under two (a symlink) has one model for both. */
  readonly byPath = new Map<string, DocModel>();
  /** One model per backend document. */
  readonly byId = new Map<DocId, DocModel>();
  private opening = new Map<string, Promise<DocModel>>();
  /** A document's model from its first `doc_open` reply until it is registered, for opens racing under another spelling. */
  private readonly creating = new Map<DocId, Promise<DocModel>>();
  /**
   * One list per first open of a path, from its `doc_open` request until its model is registered:
   * the events of that time (another window's edits, a read-only change) that come before the model exists.
   * Those about the text have its version.
   */
  private readonly openingEvents = new Set<OpeningEvent[]>();
  /** Language id → the indentation picker's last choice for that language's files. */
  private readonly chosenIndents = new Map<string, { tabSize: number; insertSpaces: boolean }>();
  contributionsVersion = 0;
  private disposers: Array<() => void> = [];

  constructor(
    readonly backend: DocBackend,
    private host: ManagerHost,
    readonly scheduler: Scheduler = frameScheduler,
  ) {}

  settings() {
    return this.host.settings();
  }

  notify(n: Parameters<ManagerHost["notify"]>[0]) {
    this.host.notify(n);
  }

  start() {
    this.disposers.push(
      onPhoneReconnect({
        pause: () => {
          for (const model of this.byId.values()) model.sync.pause();
        },
        resume: (signal) => this.resumeDocuments(signal),
      }),
      this.workspaceHistory.start(),
      this.backend.onPatched((e) => this.deliver(e.doc, e.version, (m) => m.sync.remote(e))),
      this.backend.onLanguage?.((e) => this.modelsOf(e.doc).forEach((m) => m.setLanguage(e.language, e.uiMode))) ??
        (() => {}),
      this.backend.onEncoding?.((e) =>
        this.modelsOf(e.doc).forEach((m) =>
          m.setMeta({ encoding: e.encoding, hasBom: e.hasBom, lineEnding: e.lineEnding }),
        ),
      ) ?? (() => {}),
      this.backend.onReadOnly?.((e) => this.deliver(e.doc, null, (m) => m.onBackendReadOnly(e.readOnly))) ?? (() => {}),
      this.backend.onDirty((e) => this.deliver(e.doc, e.version, (m) => m.onBackendDirty(e))),
      useProjectRoots.subscribe(() => this.libraryChanged()),
      onLibraryRootsChanged(() => this.libraryChanged()),
      onCustomFileTypesChange(() => {
        void refreshLanguageInfos().then(() => {
          for (const model of this.byId.values()) model.customFileTypesChanged();
        });
      }),
    );
    let prev = useEditorRegistry.getState().contributions;
    this.disposers.push(
      useEditorRegistry.subscribe((s) => {
        if (s.contributions === prev) return;
        prev = s.contributions;
        this.contributionsVersion++;
        for (const m of this.byId.values()) for (const slot of m.slots) slot.syncContributions();
      }),
    );
    void loadLanguageInfos(this.backend);
  }

  /** The desktop may retain a shared document or mint a new id after a host restart. */
  async resumeDocuments(signal: AbortSignal) {
    const models = [...this.byId.values()];
    const events: OpeningEvent[] = [];
    this.openingEvents.add(events);
    try {
      const snapshots = await Promise.all(
        models.map(async (model) => {
          const info = await this.backend.snapshot(model.doc).catch(() => null);
          if (signal.aborted || model.closed) return null;
          if (info?.path === model.path) return info;
          return isUntitledUri(model.path)
            ? this.backend.openUntitled(model.path)
            : model.virtual
              ? this.backend.openVirtual(model.path)
              : this.backend.open(model.path);
        }),
      );
      if (signal.aborted) return;
      for (const [i, model] of models.entries()) {
        const info = snapshots[i];
        if (model.closed || !info) continue;
        if (
          info.path !== model.path ||
          !model.sync.canResume(info, model.getMeta().dirty) ||
          (info.readOnly && !model.sync.idle)
        )
          throw new Error("Cannot safely resume document");
      }
      for (const model of models) if (!model.closed) this.byId.delete(model.doc);
      for (const [i, model] of models.entries()) {
        const info = snapshots[i];
        if (model.closed || !info) continue;
        this.byId.set(info.id, model);
        model.resume(info);
        for (const e of events)
          if (e.doc === info.id && (e.version === null || e.version >= info.version)) e.apply(model);
      }
    } finally {
      this.openingEvents.delete(events);
    }
  }

  stop() {
    this.opening.clear();
    this.disposers.splice(0).forEach((d) => d());
  }

  get(path: string): DocModel | undefined {
    return this.byPath.get(path);
  }

  /**
   * The indentation picker's choice in `path`: every file of its language takes it, those open now
   * and those opened later in this window, as a change to that language's Code Style would reach them.
   */
  setIndent(path: string, indent: { tabSize: number; insertSpaces: boolean }) {
    const language = this.byPath.get(path)?.languageId;
    if (language === undefined) return;
    this.chosenIndents.set(language, indent);
    for (const model of this.byId.values()) if (model.languageId === language) model.setIndent(indent);
  }

  /** A new model takes the indent chosen for its language. */
  private withChosenIndent(model: DocModel): DocModel {
    const indent = this.chosenIndents.get(model.languageId);
    if (indent) model.setIndent(indent);
    return model;
  }

  private modelsOf(doc: DocId): DocModel[] {
    const model = this.byId.get(doc);
    return model ? [model] : [];
  }

  private libraryChanged() {
    for (const model of this.byId.values()) model.libraryChanged();
  }

  private deliver(doc: DocId, version: number | null, apply: (model: DocModel) => void) {
    this.modelsOf(doc).forEach(apply);
    for (const events of this.openingEvents) events.push({ doc, version, apply });
  }

  private remember(model: DocModel, requested = model.path) {
    this.byId.set(model.doc, model);
    // Publish metadata and start the outline only after the open has survived a project switch.
    for (const path of [model.path, requested]) {
      if (!this.byPath.has(path)) this.addPath(model, path);
    }
    model.scheduleRefresh(0);
  }

  private addPath(model: DocModel, path: string) {
    this.byPath.set(path, model);
    model.addPath(path);
  }

  /** Registers a backend document opened outside `acquire` (a minted untitled buffer). */
  adopt(info: DocumentInfo): DocModel {
    const model = this.withChosenIndent(new DocModel(this, info));
    void model.loadLanguage();
    this.remember(model);
    _emitEditorEvent({ type: "docOpened", doc: model.doc, path: model.path, language: info.language });
    return model;
  }

  /** An untitled buffer's explicit save (Save As); `false` = cancelled or failed. */
  saveAs(model: DocModel): Promise<boolean> {
    return this.host.saveAs?.(model) ?? Promise.resolve(false);
  }

  /** Save As re-pointed `model` from its untitled URI to a real file path. */
  retarget(model: DocModel, info: DocumentInfo) {
    if (model.path === info.path) return;
    for (const path of model.paths) if (this.byPath.get(path) === model) this.byPath.delete(path);
    this.byPath.set(info.path, model);
    model.retarget(info);
  }

  /** Opens (or returns the already open) document model for `path`. */
  acquire(path: string): Promise<DocModel> {
    const existing = this.byPath.get(path);
    if (existing) {
      // A reopened file reuses this model; the ranges it touched before say nothing about the
      // text the new tab starts from, and only poison save-time whitespace trimming.
      if (!existing.getMeta().dirty) existing.modified.clear();
      // Kept without a tab for its unsaved edits: a navigation can open it as a library source now.
      if (!existing.inUse()) existing.syncReadOnly();
      return Promise.resolve(existing);
    }
    let p = this.opening.get(path);
    if (!p) {
      const events: OpeningEvent[] = [];
      this.openingEvents.add(events);
      p = (async () => {
        const catalog = loadLanguageInfos(this.backend);
        void catalog
          .then(() => {
            const desc = findLanguageDescription(uiModeForPath(path) ?? null, path);
            if (desc) return loadSupport(desc);
          })
          .catch(() => {});
        const [info] = await Promise.all([
          isUntitledUri(path)
            ? this.backend.openUntitled(path)
            : isVirtualUri(path)
              ? this.backend.openVirtual(path)
              : this.backend.open(path),
          catalog,
        ]);
        const checkOpening = (created?: DocModel) => {
          if (this.opening.get(path) === p) return;
          created?.dispose();
          void this.backend.close(info.id).catch((e) => logError("Closing a cancelled document open", e));
          throw new Error("The project changed while opening the document");
        };
        checkOpening();
        const raced = this.byPath.get(path);
        if (raced) {
          void this.backend.close(info.id);
          return raced;
        }
        // The host opens every spelling of a path (a symlink) as one document: they share its model,
        // which holds one reference to it. This open keeps its own until the model is known to stay,
        // as the last view of it may close meanwhile.
        for (let shared = this.byId.get(info.id) ?? this.creating.get(info.id); shared;) {
          // oxlint-disable-next-line no-await-in-loop -- waits for the one model this document has, then rechecks it
          const model = await Promise.resolve(shared).catch(() => null);
          checkOpening();
          if (model && !model.closed) {
            void this.backend.close(info.id);
            this.addPath(model, path);
            // Kept for the caller, which attaches in the continuations of this open: all of them
            // run before the next task. One that never attaches leaves it to release as usual.
            model.joining++;
            setTimeout(() => {
              model.joining--;
              this.release(model);
            });
            return model;
          }
          const next = this.byId.get(info.id) ?? this.creating.get(info.id);
          if (next === shared) break;
          shared = next;
        }
        const created = (async () => {
          const model = this.withChosenIndent(new DocModel(this, info));
          // The first slot must include the lazy mode, not briefly render plain text.
          await model.loadLanguage();
          checkOpening(model);
          this.remember(model, path);
          // In arrival order; what the opened text already has (an older dirty state too) is skipped.
          for (const e of events)
            if (e.doc === model.doc && (e.version === null || e.version >= info.version)) e.apply(model);
          // The linked modules can have arrived meanwhile.
          model.libraryChanged();
          _emitEditorEvent({ type: "docOpened", doc: model.doc, path: model.path, language: info.language });
          return model;
        })();
        this.creating.set(info.id, created);
        try {
          return await created;
        } finally {
          if (this.creating.get(info.id) === created) this.creating.delete(info.id);
        }
      })().finally(() => {
        this.openingEvents.delete(events);
        if (this.opening.get(path) === p) this.opening.delete(path);
      });
      this.opening.set(path, p);
    }
    return p;
  }

  /** Called when the last slot of a model goes away. */
  release(model: DocModel) {
    if (model.closed || model.inUse()) return;
    const canRelease = model.releaseGuard();
    // Defer so that "close tab + reopen in split" in one tick keeps the model.
    queueMicrotask(async () => {
      if (!canRelease()) return;
      const handoff = model.handoffRelease;
      model.handoffRelease = false;
      const files = this.settings()?.files;
      if (!handoff && files?.autoSave !== false && model.getMeta().dirty) {
        try {
          await model.save("auto");
        } catch (e) {
          logError(`autosave of ${model.path} failed`, e);
        }
      }
      // As in IDEA, a file whose changes are not saved (autosave off, or a failed save) stays
      // open without a tab: reopening shows the changes, and Save All and the exit check still
      // cover them. An untitled buffer was asked about when its tab closed.
      // Handoff to an aux editor: the sibling window already references the same document.
      if (!handoff && model.getMeta().dirty && !isUntitledUri(model.path)) {
        // Kept without a tab, it keeps only the path it was first opened under (the host's key):
        // another spelling (a symlink) can lead to another file by the time it is opened again,
        // so it is looked up again then.
        if (canRelease()) {
          const aliases = [...model.paths].filter((path) => path !== model.path);
          for (const path of aliases) model.paths.delete(path);
          this.dropPaths(model, aliases);
        }
        return;
      }
      if (!canRelease()) return;
      await model.sync.whenIdle();
      if (!canRelease()) return;
      this.forget(model);
      try {
        await this.backend.close(model.doc);
      } catch (e) {
        console.warn(`doc_close ${model.path} failed`, e);
      }
    });
  }

  /**
   * The project closed or another one replaced it: its backend documents are gone, including
   * those kept open without a tab for their unsaved changes (the leave guard already saved or
   * discarded them). Keep untitled models only when the backend supplies no
   * carried draft identities, as in older or in-memory backends.
   */
  releaseProjectDocuments(keepUntitled = true) {
    for (const path of this.opening.keys()) if (!keepUntitled || !isUntitledUri(path)) this.opening.delete(path);
    for (const model of [...this.byId.values()]) if (!keepUntitled || !isUntitledUri(model.path)) this.forget(model);
  }

  private forget(model: DocModel) {
    model.dispose();
    this.dropPaths(model, [...model.paths]);
    if (this.byId.get(model.doc) === model) this.byId.delete(model.doc);
    _emitEditorEvent({ type: "docClosed", doc: model.doc, path: model.path });
  }

  /** Unregisters `paths` of `model`, with their per-path state. */
  private dropPaths(model: DocModel, paths: string[]) {
    for (const path of paths) {
      if (this.byPath.get(path) !== model) continue;
      this.byPath.delete(path);
      markedFileClosed(path);
    }
    const without = <T>(s: Record<string, T>) => {
      const next = { ...s };
      for (const path of paths) delete next[path];
      return next;
    };
    useDocMeta.setState(without, true);
    useOutline.setState(without, true);
  }

  applySettings() {
    for (const m of this.byId.values()) m.applySettings();
  }

  resetRenderedDocs() {
    for (const model of this.byId.values()) {
      model.renderedDocsOverride = null;
      model.applySettings();
    }
  }

  /**
   * Saves dirty documents; failures are notified, and any but the autosave also rejects with them.
   * With `refused`, an explicit save leaves a file changed on disk since it was edited alone and adds
   * its document there.
   */
  async saveAll(
    reason: "explicit" | "auto" | "timed",
    skipUntitled = false,
    refused?: Set<DocModel>,
    written?: Set<string>,
  ) {
    const errors: unknown[] = [];
    await Promise.all(
      [...this.byId.values()]
        .filter((m) => !(skipUntitled && isUntitledUri(m.path)))
        .map((m) =>
          (reason === "explicit" && refused
            ? m.save(reason, { keepDiskChanges: true }).then((saved) => {
                if (!saved) refused.add(m);
              })
            : m.save(reason).then((saved) => {
                if (written && typeof saved === "string") written.add(saved);
              })
          ).catch((e) => {
            // The notification shows the message only; the log keeps the stack for reports.
            logError(`saving ${m.path} failed`, e);
            errors.push(e);
          }),
        ),
    );
    if (errors.length) {
      const e = errors[0];
      this.notify({ level: "error", title: "Could not save", body: e instanceof Error ? e.message : String(e) });
      if (reason !== "auto")
        throw errors.length === 1 ? e : new AggregateError(errors, e instanceof Error ? e.message : String(e));
    }
  }
}
