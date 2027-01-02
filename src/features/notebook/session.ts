import { Channel } from "@tauri-apps/api/core";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { VirtualItem } from "@tanstack/react-virtual";
import type {
  JupyterServer,
  NotebookCell,
  NotebookCellDoc,
  NotebookEditAck,
  NotebookSnapshot,
  NotebookEdit,
  NotebookOutputEvent,
  Sdk,
  RequestId,
} from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands, IpcError, isTauri, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { notifyEditorDocumentChanged } from "@/workbench/contributions";
import { object, OutputReducer } from "./outputs";

let savedServers: Promise<JupyterServer[]> | null = null;

export const notebookBackend = {
  open: (path: string) => call(commands.notebookOpen(path)),
  get: (id: string) => call(commands.notebookGet(id)),
  cellDocs: (id: string) => call(commands.notebookCellDocs(id)),
  edit: (id: string, version: number, edit: NotebookEdit) => call(commands.notebookEdit(id, version, edit)),
  save: (id: string) => call(commands.notebookSave(id)),
  reload: (id: string) => call(commands.notebookReload(id)),
  reloadExternal: (id: string) => call(commands.notebookReloadExternal(id)),
  undo: (id: string) => call(commands.notebookUndo(id)),
  redo: (id: string) => call(commands.notebookRedo(id)),
  close: (id: string) => call(commands.notebookClose(id)),
  interrupt: (id: string) => call(commands.notebookInterrupt(id)),
  restart: (id: string) => call(commands.notebookRestart(id)),
  execute: (
    id: string,
    cells: string[],
    python: string | null,
    request: RequestId,
    output: Channel<NotebookOutputEvent>,
  ) => call(commands.notebookExecute(id, cells, python, request, output)),
  environments: () => Promise.all([call(commands.sdkDetect("python")), call(commands.sdkPythonEffective(null))]),
  /** Saved Jupyter servers, probed over the network once for every notebook until `refresh`. */
  servers: (refresh = false) => {
    if (refresh || !savedServers)
      savedServers = call(commands.jupyterServers()).catch((error: unknown) => {
        savedServers = null;
        throw error;
      });
    return savedServers;
  },
  cancel: (request: RequestId) => commands.cancelRequest(request),
};

type Pending = { edit: NotebookEdit | { type: "undo" } | { type: "redo" }; committed: boolean };
type ErrorOwner = "load" | "mutation" | "save" | "execution" | "kernel" | "environment" | "reload" | "other";

const PYTHON_KEY = "openidea.notebook.python:";
function savedPython(path: string): string | null {
  try {
    return globalThis.localStorage?.getItem(PYTHON_KEY + path) || null;
  } catch {
    return null;
  }
}
export interface NotebookViewState {
  snapshot: NotebookSnapshot | null;
  loading: boolean;
  error: string | null;
  running: boolean;
  /** The cell the kernel is running now; `since` is this client's clock, for the live timer. */
  executing: { cell: string; since: number } | null;
  /** Cells of the current run that have not started. */
  queued: ReadonlySet<string>;
  frozen: boolean;
  kernel: string;
  python: string | null;
  environments: Sdk[];
  /** Saved Jupyter servers and their kernel specs. */
  servers: JupyterServer[];
  pending: number;
  /** Language-server documents of the code cells, by cell id (none without a server). */
  cellDocs: ReadonlyMap<string, NotebookCellDoc>;
  /** A location to show (navigation into a cell); `seq` tells repeated requests apart. */
  reveal: CellReveal | null;
}

/** Identifies one notebook editor among those showing a session (split panes). */
export type NotebookView = object;

export interface CellReveal {
  cell: string;
  /** 0-based line, UTF-16 column within the cell. */
  selection?: { line: number; col: number };
  /** Where the cell lands in the viewport: at the top, or scrolled only as far as needed. */
  align?: "start" | "auto";
  /** What is shown: the cell's text (default), or the cell itself, selected without editing it. */
  target?: "cell";
  /** Whether showing it takes keyboard focus (default); false keeps focus where it is, as in Structure selection. */
  focus?: boolean;
  /** The only editor to act on it; every one when absent. */
  view?: NotebookView;
  seq: number;
}

/** A cell's text with the line ends its editor counts positions in. */
export const editorLines = (text: string) => text.replace(/\r\n?/g, "\n");

/** Offset `pos` of `text` as a reveal position: 0-based line and UTF-16 column. */
export function positionOf(text: string, pos: number): { line: number; col: number } {
  const before = text.slice(0, pos);
  const lineStart = before.lastIndexOf("\n") + 1;
  return { line: before.split("\n").length - 1, col: pos - lineStart };
}

/** Whether two cell-document maps name the same cells and documents. */
function sameCellDocs(
  before: ReadonlyMap<string, NotebookCellDoc>,
  after: ReadonlyMap<string, NotebookCellDoc>,
): boolean {
  if (before.size !== after.size) return false;
  for (const [cell, doc] of after) {
    const old = before.get(cell);
    if (!old || old.doc !== doc.doc || old.uri !== doc.uri) return false;
  }
  return true;
}

/**
 * Where the caret goes after undo/redo turned `before` into `after`: the end of the changed
 * text, as IDEA puts it at the undone change; the old caret when the cell did not change.
 */
export function caretAfterHistory(before: string, after: string, head: number): { line: number; col: number } {
  if (before === after) return positionOf(after, Math.min(head, after.length));
  let prefix = 0;
  const max = Math.min(before.length, after.length);
  while (prefix < max && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  return positionOf(after, after.length - suffix);
}

function isNotebookSnapshot(result: NotebookSnapshot | NotebookEditAck): result is NotebookSnapshot {
  return Array.isArray((result as NotebookSnapshot).cells);
}

const adjacent = ({ cells }: NotebookSnapshot, a: string, b: string) =>
  Math.abs(cells.findIndex((cell) => cell.id === a) - cells.findIndex((cell) => cell.id === b)) === 1;

/** Cell ids survive insertions and deletions elsewhere. A cell moved if it crossed
 * another surviving cell, even if its absolute index stayed the same. */
function conflictsWithReload(before: NotebookSnapshot, after: NotebookSnapshot, pending: Pending[]): boolean {
  if (!pending.length) return false;
  const positions = new Map(before.cells.map((cell, index) => [cell.id, index]));
  const changed = (id: string | null) => {
    if (id === null) return false;
    const from = positions.get(id);
    const to = after.cells.findIndex((cell) => cell.id === id);
    if (from === undefined || to < 0 || JSON.stringify(before.cells[from]) !== JSON.stringify(after.cells[to]))
      return true;
    return after.cells.some((cell, index) => {
      const previous = positions.get(cell.id);
      if (previous === undefined) return false;
      return (previous < from && index > to) || (previous > from && index < to);
    });
  };
  return pending.some(({ edit }) => {
    if (edit.type === "undo" || edit.type === "redo") return true;
    if (edit.type === "insertCell" || edit.type === "pasteCell") return changed(edit.after);
    if (edit.type === "mergeCells" && (changed(edit.with) || !adjacent(after, edit.cell, edit.with))) return true;
    return changed(edit.cell) || (edit.type === "moveCell" && changed(edit.before));
  });
}

// Kernel output, counts and timing can change while the user types.
function conflictsWithRebase(before: NotebookSnapshot, after: NotebookSnapshot, pending: Pending[]): boolean {
  const strip = ({ outputs: _outputs, executionCount: _count, metadata, ...content }: NotebookCell) => {
    const { execution: _timing, ...rest } = object(metadata);
    return { ...content, metadata: rest };
  };
  const changed = (id: string) => {
    const stale = before.cells.find((entry) => entry.id === id);
    const fresh = after.cells.find((entry) => entry.id === id);
    return !stale || !fresh || JSON.stringify(strip(stale)) !== JSON.stringify(strip(fresh));
  };
  // The edits that replace or remove the text of a cell, or need one to go below.
  return pending.some(
    ({ edit }) =>
      ((edit.type === "insertCell" || edit.type === "pasteCell") &&
        edit.after !== null &&
        !after.cells.some((cell) => cell.id === edit.after)) ||
      (["setSource", "splitCell", "mergeCells", "deleteCell"].includes(edit.type) &&
        "cell" in edit &&
        changed(edit.cell)) ||
      (edit.type === "mergeCells" && (changed(edit.with) || !adjacent(after, edit.cell, edit.with))),
  );
}

/** One session/queue per file; tabs and mounted React views do not own its lifetime. */
export class NotebookSession {
  private state: NotebookViewState = {
    snapshot: null,
    loading: false,
    error: null,
    running: false,
    executing: null,
    queued: new Set(),
    frozen: false,
    kernel: "idle",
    python: null,
    environments: [],
    servers: [],
    pending: 0,
    cellDocs: new Map(),
    reveal: null,
  };
  private listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  private pending: Pending[] = [];
  /** Dirty and pending values last announced through `notifyEditorDocumentChanged`. */
  private publishedDirty = false;
  private publishedPending = 0;
  private reloading = Promise.resolve();
  private reloadConflict: "disk" | "rebase" | null = null;
  private pumping: Promise<void> | null = null;
  private blocked = false;
  private disposed = false;
  private authoritativeVersion = -1;
  private executionCancelled = false;
  private generation = 0;
  private execution: Promise<void> | null = null;
  private request: RequestId | null = null;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  private output = new OutputReducer();
  private stopEvents: (() => void) | null = null;
  private errors = new Map<ErrorOwner, { cause: unknown; message: string }>();
  /** Orders cell-document lookups so a slow one cannot publish over a newer answer. */
  private cellDocsSeq = 0;
  private revealSeq = 0;
  // EditorState contains selection and syntax state, but deliberately no local history.
  readonly editors = new Map<string, EditorState>();
  /** The mounted editors of each cell (split panes show several), the one used last at the end. */
  private views = new Map<string, Set<EditorView>>();
  readonly markdownEditing = new Set<string>();
  /** Cells folded to one line, source and outputs (view state, not saved in the notebook). */
  readonly collapsedCells = new Set<string>();
  /**
   * How this session saw each cell's last reply: `.ipynb` has no field for it. `date` ties it
   * to the run recorded in the cell's metadata.
   */
  readonly replies = new Map<string, { date: unknown; ok: boolean }>();
  /** Cells whose output this session stopped forwarding. Not written into the notebook. */
  readonly truncated = new Set<string>();
  /** Code cells whose outputs alone are folded. */
  readonly hiddenOutputs = new Set<string>();
  selectedCell: string | null = null;
  /** The cell whose editor holds DOM focus, tracked so history can put its caret back. */
  focusedCell: string | null = null;
  scrollTop = 0;
  /** Measured cell heights must travel with the scroll offset when a tab remounts. */
  measurements: VirtualItem[] = [];
  /** The last `reveal` request a cell editor carried out. */
  revealed = 0;

  constructor(
    readonly path: string,
    private backend = notebookBackend,
    private desktop = isTauri(),
  ) {
    this.state = { ...this.state, python: savedPython(path) };
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getState = () => this.state;
  isDirty = () => this.pending.length > 0 || !!this.state.snapshot?.dirty;
  private publish(patch: Partial<NotebookViewState> = {}) {
    const error = [...this.errors.values()].at(-1)?.message ?? null;
    this.state = { ...this.state, ...patch, error, pending: this.pending.length };
    const pending = this.pending.length;
    const dirty = pending > 0 || !!this.state.snapshot?.dirty;
    const notify = dirty !== this.publishedDirty || pending !== this.publishedPending;
    this.publishedDirty = dirty;
    this.publishedPending = pending;
    this.listeners.forEach((listener) => listener());
    if (notify) notifyEditorDocumentChanged();
  }
  report(error: unknown, owner: ErrorOwner = "other") {
    this.reportOperation(error, owner);
  }
  private reportOperation(error: unknown, owner: ErrorOwner) {
    // UI promise catches and operations waiting on flush re-report the same
    // failure. Keep its original owner so only the real recovery clears it.
    if ([...this.errors.values()].some((entry) => entry.cause === error)) return;
    this.errors.delete(owner);
    this.errors.set(owner, { cause: error, message: error instanceof Error ? error.message : String(error) });
    this.publish();
  }
  private recover(...owners: ErrorOwner[]) {
    for (const owner of owners) this.errors.delete(owner);
    this.publish();
  }
  private accept(snapshot: NotebookSnapshot) {
    if (this.disposed) return;
    const current = this.state.snapshot;
    if (current && (current.id !== snapshot.id || snapshot.version < this.authoritativeVersion)) return;
    this.authoritativeVersion = snapshot.version;
    if (current && current.version > snapshot.version) {
      // Only Channel output reductions can be newer than the latest full
      // snapshot. Take acknowledged user fields/order, retain newer outputs.
      const outputCells = new Map(current.cells.map((cell) => [cell.id, cell]));
      snapshot = {
        ...snapshot,
        version: current.version,
        dirty: current.dirty,
        cells: snapshot.cells.map((cell) => {
          const newer = outputCells.get(cell.id);
          return newer && cell.cellType === "code"
            ? { ...cell, outputs: newer.outputs, executionCount: newer.executionCount, metadata: newer.metadata }
            : cell;
        }),
      };
    }
    this.publish({ snapshot });
    const live = new Set(snapshot.cells.map((cell) => cell.id));
    for (const id of this.editors.keys()) if (!live.has(id)) this.editors.delete(id);
    this.syncCellDocs(snapshot);
  }
  /**
   * A source edit acknowledges version flags only. Keep the cells and outputs already
   * on screen, unless the version jumped because a cell ran and Channel events may
   * still be in flight — then refetch so those outputs are not dropped.
   */
  private async acceptEdit(result: NotebookSnapshot | NotebookEditAck, edit: Pending["edit"]) {
    if (isNotebookSnapshot(result)) {
      this.accept(result);
      return;
    }
    const current = this.state.snapshot;
    if (!current || this.disposed) return;
    if (result.version > current.version + 1) {
      this.accept(await this.backend.get(current.id));
      return;
    }
    const source = edit.type === "setSource" ? edit : null;
    const cells = source
      ? current.cells.map((cell) => (cell.id === source.cell ? { ...cell, source: source.source } : cell))
      : current.cells;
    if (result.version < this.authoritativeVersion) {
      this.publish({
        snapshot: {
          ...current,
          cells,
          dirty: current.dirty || result.dirty,
          canUndo: result.canUndo,
          canRedo: result.canRedo,
        },
      });
      this.syncCellDocs(this.state.snapshot!);
      return;
    }
    this.authoritativeVersion = result.version;
    const snapshot = {
      ...current,
      cells,
      version: Math.max(current.version, result.version),
      dirty: result.dirty,
      canUndo: result.canUndo,
      canRedo: result.canRedo,
    };
    this.publish({ snapshot });
    this.syncCellDocs(snapshot);
  }
  /**
   * The backend gives cells their documents as it applies edits; fetch them when the code
   * cells change. The ids alone are not enough: the backend also hands a cell a new
   * `DocId` when its servers open the notebook again (a restarted language server, a
   * reopened file), and a request on a spent id answers "DocId#N is not open". The
   * lookup is cheap, so it runs on every snapshot and only publishes what moved.
   */
  private syncCellDocs(snapshot: NotebookSnapshot) {
    const seq = ++this.cellDocsSeq;
    Promise.resolve()
      .then(() => this.backend.cellDocs(snapshot.id))
      .then(
        (docs) => {
          if (this.disposed || seq !== this.cellDocsSeq) return;
          const next = new Map(docs.map((doc) => [doc.cell, doc]));
          if (sameCellDocs(this.state.cellDocs, next)) return;
          this.publish({ cellDocs: next });
        },
        // Without language servers cells keep plain editing.
        () => {},
      );
  }
  /** The cell whose language-server document has `uri`. */
  cellOfUri(uri: string): string | null {
    for (const doc of this.state.cellDocs.values()) if (doc.uri === uri) return doc.cell;
    return null;
  }
  /** Shows `cell` (and a location in it) in the notebook's editor. */
  reveal(
    cell: string,
    selection?: { line: number; col: number },
    align: CellReveal["align"] = "start",
    options?: Pick<CellReveal, "target" | "view" | "focus">,
  ) {
    this.selectedCell = cell;
    this.publish({ reveal: { cell, selection, align, ...options, seq: ++this.revealSeq } });
  }
  /** Selects the cell at `index`, where another one has been removed, or the last one. */
  selectAt(index: number, view?: NotebookView) {
    const cells = this.cells();
    const next = cells[Math.min(index, cells.length - 1)];
    if (next) this.reveal(next.id, undefined, "auto", { view, target: "cell" });
  }
  /** Claims a request for the cell it names; false once it has been carried out. */
  takeReveal(reveal: CellReveal): boolean {
    if (this.revealed >= reveal.seq) return false;
    this.revealed = reveal.seq;
    return true;
  }
  /** Shows a Markdown cell's source, or its rendered text. */
  setMarkdownEditing(cell: string, editing: boolean) {
    if (this.markdownEditing.has(cell) === editing) return;
    if (editing) this.markdownEditing.add(cell);
    else this.markdownEditing.delete(cell);
    this.publish();
  }
  /**
   * Moves the caret from `cell` into the nearest cell before or after it that shows an editor
   * (code, or Markdown being edited), at `col` of its last or first line. False when there is none.
   */
  revealAdjacent(cell: string, direction: 1 | -1, col: number): boolean {
    const cells = this.cells();
    for (let i = cells.findIndex((c) => c.id === cell) + direction; i >= 0 && i < cells.length; i += direction) {
      const next = cells[i]!;
      if (next.cellType !== "code" && !(next.cellType === "markdown" && this.markdownEditing.has(next.id))) continue;
      this.reveal(next.id, { line: direction > 0 ? 0 : Number.MAX_SAFE_INTEGER, col }, "auto");
      return true;
    }
    return false;
  }
  /** Resolves once queued edits reached the backend (or failed); never rejects. */
  async settled() {
    if (this.pumping) await this.pumping.catch(() => {});
  }
  load(opened?: NotebookSnapshot): Promise<void> {
    if (this.loading) return this.loading;
    if (this.disposed) return Promise.reject(new Error("Notebook is closed"));
    this.publish({ loading: true });
    this.loading = (async () => {
      if (!this.desktop) throw new Error("Notebook editing and execution require the desktop app.");
      const snapshot = opened ?? (await this.backend.open(this.path));
      // Closing a still-loading tab must release the real backend document too.
      if (this.disposed) {
        await this.backend.close(snapshot.id);
        return;
      }
      this.accept(snapshot);
      this.recover("load");
      const offKernel = onIdeEvent("notebookKernel", (event) => {
        if (this.disposed || event.path !== snapshot.path || event.id !== snapshot.id) return;
        this.publish({ kernel: event.state });
        if (event.message) this.reportOperation(event.message, "kernel");
      });
      // Another program wrote the file (a save replaces it, so it can arrive as created).
      const paths = new Set([this.path, snapshot.path]);
      const offFiles = onIdeEvent("fsChanged", (event) => {
        if (!this.disposed && [...event.created, ...event.modified].some((p) => paths.has(p)))
          this.reloading = this.reloading.then(() => this.reloadExternal());
      });
      this.stopEvents = () => {
        offKernel();
        offFiles();
      };
      void this.detectEnvironments();
    })()
      .catch((error) => {
        this.reportOperation(error, "load");
        this.loading = null;
        throw error;
      })
      .finally(() => this.publish({ loading: false }));
    return this.loading;
  }
  /**
   * Takes a change another program made to the file, as an editor reloads a file it has no
   * unsaved changes in. With unsaved changes, a run or a lifecycle operation here, the file is
   * left alone and Save reports the conflict; the backend checks again under its lock.
   */
  private async reloadExternal() {
    const snapshot = this.state.snapshot;
    if (!snapshot || this.disposed || this.isDirty() || this.pumping || this.state.running || this.state.frozen) return;
    // A closed or retired notebook has nothing to take; Reload from Disk still works.
    const reloaded = await this.backend.reloadExternal(snapshot.id).catch(() => null);
    if (!reloaded || this.disposed || this.state.snapshot?.id !== reloaded.id) return;
    // Check the whole queue before sending any edits. Keep local editor state (including
    // the selection) for the drafts still overlaid on the incoming snapshot.
    this.reloadConflict = conflictsWithReload(snapshot, reloaded, this.pending) ? "disk" : null;
    const drafts = new Set(this.pendingSources().map(({ cell }) => cell));
    for (const id of this.editors.keys()) if (!drafts.has(id)) this.editors.delete(id);
    this.output.reset();
    this.accept(reloaded);
  }
  async detectEnvironments(refreshServers = false) {
    // Saved servers answer over the network, or not at all: local interpreters do not wait.
    // They are optional: an untrusted project or an unreachable store leaves local ones.
    const servers = this.backend.servers(refreshServers).catch(() => []);
    try {
      const [environments, effective] = await this.backend.environments();
      if (!this.disposed) {
        this.publish({ environments, python: this.state.python ?? effective });
        this.recover("environment");
      }
    } catch (error) {
      if (!this.disposed) this.reportOperation(error, "environment");
    }
    const listed = await servers;
    if (!this.disposed) this.publish({ servers: listed });
  }
  selectPython(python: string) {
    if (this.state.running || this.state.frozen) return;
    try {
      globalThis.localStorage?.setItem(PYTHON_KEY + this.path, python);
    } catch {
      /* Interpreter preference is optional when storage is unavailable. */
    }
    this.publish({ python });
  }
  pendingSources() {
    const sources = new Map<string, string>();
    /** Text split off the start of a cell, which later edits of the cell do not carry. */
    const above = new Map<string, string>();
    for (const { edit } of this.pending) {
      if (edit.type === "setSource" || edit.type === "mergeCells") sources.set(edit.cell, edit.source);
      else if (edit.type === "splitCell") {
        sources.set(edit.cell, edit.below);
        above.set(edit.cell, `${above.get(edit.cell) ?? ""}${edit.above}\n`);
      }
    }
    return [...sources].map(([cell, source]) => ({ cell, source: (above.get(cell) ?? "") + source }));
  }

  /** Pending source is overlaid, never replaced by an older IPC response. */
  cells() {
    // A cell being merged into its neighbour is gone: text typed there would have no cell to go to.
    const merged = new Set(this.pending.map(({ edit }) => (edit.type === "mergeCells" ? edit.with : null)));
    const cells = (this.state.snapshot?.cells ?? []).filter((cell) => !merged.has(cell.id));
    return cells.map((cell) => {
      let source = cell.source;
      for (const { edit } of this.pending) {
        if ((edit.type === "setSource" || edit.type === "mergeCells") && edit.cell === cell.id) source = edit.source;
        // What is typed next goes into the lower part, also before the backend answers.
        else if (edit.type === "splitCell" && edit.cell === cell.id) source = edit.below;
      }
      return source === cell.source ? cell : { ...cell, source };
    });
  }
  edit(edit: NotebookEdit) {
    if (this.disposed || this.state.frozen || !this.state.snapshot) return;
    if (this.state.running && edit.type !== "setSource") {
      this.reportOperation(new Error("Stop execution before changing notebook structure."), "mutation");
      return;
    }
    const last = this.pending.at(-1);
    // Never mutate an in-flight intent; only coalesce an unsent tail.
    if (
      edit.type === "setSource" &&
      last &&
      !last.committed &&
      last !== this.inflight &&
      last.edit.type === "setSource" &&
      last.edit.cell === edit.cell
    )
      last.edit = edit;
    else this.pending.push({ edit, committed: false });
    this.publish();
    if (!this.blocked) void this.pump().catch(() => {});
  }
  private inflight: Pending | null = null;
  private pump(): Promise<void> {
    if (this.pumping) return this.pumping;
    this.pumping = this.reloading
      .then(async () => {
        while (this.pending.length && !this.disposed) {
          const item = this.pending[0]!;
          if (this.reloadConflict)
            throw new Error(
              tx("A notebook cell changed on disk. Copy your pending edits, then reload the notebook from disk."),
            );
          this.inflight = item;
          let snapshot = this.state.snapshot!;
          if (!item.committed) {
            try {
              const result =
                item.edit.type === "undo" || item.edit.type === "redo"
                  ? // oxlint-disable-next-line no-await-in-loop -- queued edits commit in order against the snapshot accepted by the previous edit.
                    await this.backend[item.edit.type](snapshot.id)
                  : // oxlint-disable-next-line no-await-in-loop -- queued edits commit in order against the snapshot accepted by the previous edit.
                    await this.backend.edit(snapshot.id, snapshot.version, item.edit);
              item.committed = true;
              // oxlint-disable-next-line no-await-in-loop -- a jumped source acknowledgement refetches before the next queued edit.
              await this.acceptEdit(result, item.edit);
            } catch (error) {
              if (
                !(error instanceof IpcError) ||
                error.kind !== "outOfSync" ||
                item.edit.type === "undo" ||
                item.edit.type === "redo"
              )
                throw error;
              const stale = snapshot;
              // oxlint-disable-next-line no-await-in-loop -- out-of-sync recovery refetches the snapshot before rebasing; the queue stays blocked meanwhile.
              snapshot = await this.backend.get(snapshot.id);
              // The refetch advances the base of every queued draft, including later cells.
              if (conflictsWithRebase(stale, snapshot, this.pending)) this.reloadConflict = "rebase";
              this.accept(snapshot);
              if (this.reloadConflict) continue;
              // oxlint-disable-next-line no-await-in-loop -- the rebased edit must commit before the next queued edit is processed.
              const result = await this.backend.edit(snapshot.id, snapshot.version, item.edit);
              item.committed = true;
              // oxlint-disable-next-line no-await-in-loop -- a jumped source acknowledgement refetches before the next queued edit.
              await this.acceptEdit(result, item.edit);
            }
          }
          this.pending.shift();
          this.recover("mutation");
        }
      })
      .catch((error) => {
        this.blocked = true;
        this.reportOperation(error, "mutation");
        throw error;
      })
      .finally(() => {
        this.inflight = null;
        this.pumping = null;
      });
    return this.pumping;
  }
  async flush() {
    await this.load();
    this.blocked = false;
    await this.pump();
    if (this.pending.length)
      throw new Error("Notebook edits have not been committed. Retry edits or discard explicitly.");
  }
  async save() {
    try {
      await this.flush();
      this.accept(await this.backend.save(this.state.snapshot!.id));
      this.recover("save");
    } catch (error) {
      this.reportOperation(error, "save");
      throw error;
    }
  }
  private async history(direction: "undo" | "redo", view?: NotebookView) {
    if (this.state.running || this.state.frozen) throw new Error("Stop execution before undo or redo.");
    if (!this.state.snapshot) await this.load();
    if (this.state.running || this.state.frozen || this.disposed) throw new Error("Notebook is busy or closing.");
    // History is a queue barrier: later typing must commit AFTER undo/redo, not
    // race it and get overwritten by the history response.
    // The response re-accepts a full snapshot and the cell views re-render, which
    // drops the caret; put it back where the change happened once it is authoritative.
    const focused = this.focusedCell;
    const editor = focused ? this.editors.get(focused) : null;
    const before = editor?.doc.toString();
    const head = editor?.selection.main.head ?? 0;
    const selected = this.selectedCell;
    const at = this.cells().findIndex((c) => c.id === selected);
    this.pending.push({ edit: { type: direction }, committed: false });
    this.publish();
    this.blocked = false;
    await this.pump();
    // An undone Paste takes the selected cell away, and the keyboard focus with it.
    if (at >= 0 && this.selectedCell === selected && !this.cells().some((c) => c.id === selected))
      this.selectAt(at, view);
    const after = this.state.snapshot?.cells.find((c) => c.id === focused)?.source;
    if (focused && before !== undefined && after !== undefined && this.showsEditor(focused))
      this.reveal(focused, caretAfterHistory(before, after, head), "auto");
  }
  /** Records that `view` shows `cell`, and is the editor of the cell in use when `used`. */
  addView(cell: string, view: EditorView, used: boolean) {
    const views = [...(this.views.get(cell) ?? [])].filter((other) => other !== view);
    this.views.set(cell, new Set(used ? [...views, view] : [view, ...views]));
  }
  removeView(cell: string, view: EditorView) {
    this.views.get(cell)?.delete(view);
  }
  /** The mounted editor of the cell that was used last. */
  viewOf(cell: string): EditorView | undefined {
    return [...(this.views.get(cell) ?? [])].at(-1);
  }
  /** The caret in the cell's text; null when no editor has shown that text. */
  caret(cell: string): number | null {
    const state = this.viewOf(cell)?.state ?? this.editors.get(cell);
    const source = this.cells().find((c) => c.id === cell)?.source;
    if (!state || source === undefined || state.doc.toString() !== editorLines(source)) return null;
    return state.selection.main.head;
  }
  /** Whether the cell shows a CodeMirror editor the reveal can move the caret into. */
  showsEditor(cell: string): boolean {
    const found = this.state.snapshot?.cells.find((c) => c.id === cell);
    return !!found && (found.cellType === "code" || this.markdownEditing.has(cell));
  }
  undo = (view?: NotebookView) => this.history("undo", view);
  redo = (view?: NotebookView) => this.history("redo", view);

  private refresh(): Promise<void> {
    this.refreshAgain = true;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      while (this.refreshAgain && !this.disposed) {
        this.refreshAgain = false;
        const id = this.state.snapshot!.id;
        // oxlint-disable-next-line no-await-in-loop -- refresh responses are accepted in order; refreshAgain is rechecked after each fetch.
        this.accept(await this.backend.get(id));
      }
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }
  /** Runs `cells`: ids, or the code cells it picks once queued edits are committed; every code cell by default. */
  execute(cells: string[] | ((cells: NotebookCell[]) => NotebookCell[]) = (all) => all): Promise<void> {
    if (this.state.running || this.state.frozen || this.disposed)
      return Promise.reject(new Error("Notebook is busy or closing."));
    this.publish({ running: true });
    this.executionCancelled = false;
    const generation = ++this.generation;
    this.output.reset();
    this.execution = (async () => {
      await this.flush();
      if (this.state.frozen || this.executionCancelled || generation !== this.generation) return;
      const snapshot = this.state.snapshot!;
      const ids = Array.isArray(cells)
        ? cells
        : cells(snapshot.cells)
            .filter((cell) => cell.cellType === "code")
            .map((cell) => cell.id);
      if (!ids.length) return;
      const request = nextRequestId();
      this.request = request;
      let { executing, queued } = this.state;
      queued = new Set(ids);
      this.publish({ queued });
      const channel = new Channel<NotebookOutputEvent>();
      let buffered: NotebookOutputEvent[] = [];
      let frame: number | null = null;
      let overflow = false;
      channel.onmessage = (event) => {
        if (this.disposed || generation !== this.generation || event.id !== snapshot.id) return;
        // Read here, not from the bounded buffer below: a flood must not hide which cell runs
        // or that its output was truncated.
        if (event.kind === "output_truncated") this.truncated.add(event.cell);
        if (event.kind === "execution_timing") {
          const { key, date, status } = object(event.content);
          if (key === "iopub.status.busy") {
            this.truncated.delete(event.cell);
            executing = { cell: event.cell, since: Date.now() };
            queued = new Set([...queued].filter((id) => id !== event.cell));
          } else if (key === "shell.execute_reply") {
            executing = null;
            this.replies.set(event.cell, { date, ok: status === "ok" });
          }
        }
        // Bound retained Channel work. A flood recovers from backend state instead
        // of retaining an unbounded browser queue or losing authoritative output.
        if (buffered.length < 256 && !overflow) buffered.push(event);
        else {
          overflow = true;
          buffered = [];
          this.output.recover();
        }
        if (frame !== null) return;
        frame = requestAnimationFrame(() => {
          frame = null;
          if (this.disposed || generation !== this.generation) {
            buffered = [];
            return;
          }
          let refresh = overflow;
          overflow = false;
          const reduced = this.output.reduceBatch(this.state.snapshot!, buffered);
          const current = reduced.snapshot;
          refresh ||= reduced.refresh;
          buffered = [];
          // A frame left over from a finished run must not mark its cells again.
          const live = this.request === request;
          const run = live ? { executing, queued: this.executionCancelled ? new Set<string>() : queued } : {};
          if (live || current !== this.state.snapshot) this.publish({ snapshot: current, ...run });
          if (refresh) void this.refresh().catch((error) => this.reportOperation(error, "execution"));
        });
      };
      try {
        const result = await this.backend.execute(snapshot.id, ids, this.state.python, request, channel);
        if (generation === this.generation) this.accept(result);
      } finally {
        if (generation === this.generation && !this.disposed) await this.refresh();
      }
      if (generation === this.generation && !this.executionCancelled) this.recover("execution", "kernel");
    })()
      .catch((error) => {
        this.reportOperation(error, "execution");
        throw error;
      })
      .finally(() => {
        this.request = null;
        this.execution = null;
        this.publish({ running: false, executing: null, queued: new Set() });
      });
    return this.execution;
  }
  async interrupt() {
    this.executionCancelled = true;
    this.publish({ queued: new Set() });
    if (!this.state.snapshot) return;
    // Batch cancellation precedes interrupt in the host; cancelRequest is an
    // additional route for requests still waiting on kernel admission/startup.
    try {
      if (this.request !== null) await this.backend.cancel(this.request);
    } finally {
      await this.backend.interrupt(this.state.snapshot.id);
    }
  }
  private async drain() {
    const execution = this.execution;
    if (!execution) return;
    try {
      await this.interrupt();
    } finally {
      await execution.catch(() => {});
    }
  }
  async restart() {
    if (this.state.frozen) throw new Error("Notebook is closing.");
    this.publish({ frozen: true });
    ++this.generation;
    try {
      await this.drain();
      await this.flush();
      this.output.reset();
      this.accept(await this.backend.restart(this.state.snapshot!.id));
      this.publish({ kernel: "idle" });
      this.recover("execution", "kernel");
    } catch (error) {
      this.reportOperation(error, "kernel");
      throw error;
    } finally {
      this.publish({ frozen: false });
    }
  }
  async prepareClose() {
    this.publish({ frozen: true });
    if (this.loading) await this.loading.catch(() => {});
    // An invalid/unavailable file never acquired a backend document.
    if (!this.state.snapshot) return;
    try {
      await this.flush();
    } catch (error) {
      // Keep the draft dirty so closing can still offer Discard. Save will reject it again.
      if (!this.reloadConflict) throw error;
    } finally {
      await this.drain();
    }
  }
  cancelClose() {
    if (!this.disposed) this.publish({ frozen: false });
  }
  async discard() {
    this.publish({ frozen: true });
    ++this.generation;
    try {
      await this.drain();
      if (this.pumping) await this.pumping.catch(() => {});
      const snapshot = this.state.snapshot;
      if (!snapshot) return;
      // A conflicting rebase can be another window's unsaved edit. Only our draft is disposable.
      const reloaded =
        this.reloadConflict === "rebase" ? await this.backend.get(snapshot.id) : await this.backend.reload(snapshot.id);
      this.pending = [];
      this.reloadConflict = null;
      this.blocked = false;
      this.editors.clear();
      this.output.reset();
      this.accept(reloaded);
      this.recover("mutation", "save", "reload");
    } catch (error) {
      this.reportOperation(error, "reload");
      throw error;
    }
  }
  async close() {
    this.publish({ frozen: true });
    ++this.generation;
    try {
      // The host close interrupts, drains and shuts down authoritatively, and a
      // retired project already rejects interrupt. Never let that skip release.
      await this.drain().catch(() => {});
      if (this.pumping) await this.pumping.catch(() => {});
      if (this.loading) await this.loading.catch(() => {});
      const snapshot = this.state.snapshot;
      if (snapshot) await this.backend.close(snapshot.id);
    } finally {
      this.disposed = true;
      this.stopEvents?.();
      this.editors.clear();
      this.listeners.clear();
    }
  }
}

const sessions = new Map<string, NotebookSession>();
const sessionListeners = new Set<() => void>();
// Deferred: a session is often created while a notebook editor renders.
const sessionsChanged = () => queueMicrotask(() => sessionListeners.forEach((fn) => fn()));
/** Calls `fn` after a notebook session opens or closes. */
export function onNotebookSessionsChange(fn: () => void): () => void {
  sessionListeners.add(fn);
  return () => void sessionListeners.delete(fn);
}
export function notebookSession(path: string): NotebookSession {
  let session = sessions.get(path);
  if (!session) {
    session = new NotebookSession(path);
    sessions.set(path, session);
    sessionsChanged();
  }
  return session;
}
export function existingNotebookSession(path: string) {
  return sessions.get(path);
}
/** Open sessions, the notebook made active last at the end. */
export function notebookSessions(): Iterable<NotebookSession> {
  return sessions.values();
}
export function markNotebookActive(path: string) {
  const session = sessions.get(path);
  if (!session) return;
  sessions.delete(path);
  sessions.set(path, session);
}
export async function closeNotebook(path: string) {
  const session = sessions.get(path);
  if (!session) return;
  try {
    await session.close();
  } finally {
    if (sessions.get(path) === session) {
      sessions.delete(path);
      sessionsChanged();
    }
  }
}
