/** Workspace edits contribute history markers; their text patches never enter local history. */
import { invertedEffects, isolateHistory, redo, undo } from "@codemirror/commands";
import { EditorState, Prec, StateEffect, Transaction, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import {
  _emitWorkspaceEditHistory,
  _provideWorkspaceHistory,
  isExternalChange,
  settleWorkspaceEdit,
  workspaceEditFollowUps,
  workspaceEditMarker,
  type WorkspaceEditFollowUp,
} from "@/editor/api";
import { editorsFollowAppliedMoves, reversedMoves, withEditorsFollowing } from "@/editor/fileMoves";
import { call, commands, onIdeEvent, type FileMove } from "@/platform/ipc";
import { projectSession } from "@/platform/projectSession";
import { historyLayoutFallback } from "../cm/baseKeymap";

interface Marker {
  id: number;
  redo: boolean;
}
const marker = StateEffect.define<Marker>();

export interface WorkspaceHistoryTarget {
  path: string;
  state(): EditorState;
  dispatch(tr: Transaction): void;
}

export class WorkspaceHistory {
  private targets = new Set<WorkspaceHistoryTarget>();
  private records = new Map<number, { paths: string[]; moves: FileMove[]; undone: boolean }>();
  private project = projectSession();
  private busy = false;
  private moving = false;
  /** Reverting or reapplying a refactoring's follow-up edits while `busy`. */
  private following = false;

  constructor(
    private synced: () => Promise<void>,
    private notify: (n: { level: "error"; title: string; body: string }) => void,
  ) {}

  start(): () => void {
    const stop = onIdeEvent("workspaceEditApplied", ({ id, paths, moves }) => {
      if (this.project !== projectSession()) {
        this.records.clear();
        this.project = projectSession();
      }
      // A new edit invalidates redo for any overlapping workspace transaction.
      for (const [key, record] of this.records)
        if (
          record.undone &&
          record.paths.some((path) => this.affects(paths, path) || paths.some((root) => root.startsWith(`${path}/`)))
        )
          this.records.delete(key);
      this.records.set(id, { paths, moves, undone: false });
      while (this.records.size > 20) this.records.delete(this.records.keys().next().value!);
      for (const target of this.targets) if (this.affects(paths, target.path)) this.mark(target, id);
      // Now, before the file watcher reports the old paths gone and their tabs close.
      void editorsFollowAppliedMoves(moves);
    });
    const unprovide = _provideWorkspaceHistory((id, redo) => this.run(id, redo));
    return () => {
      stop();
      unprovide();
      this.records.clear();
    };
  }

  private affects(paths: string[], path: string) {
    return paths.some((root) => path === root || path.startsWith(`${root}/`));
  }

  attach(target: WorkspaceHistoryTarget, restore = true): () => void {
    this.targets.add(target);
    if (!restore) return () => this.targets.delete(target);
    const records = [...this.records].filter(([, record]) => this.affects(record.paths, target.path));
    for (const [id] of records) this.mark(target, id);
    // Build the same done/undone marker stacks as existing editors, without
    // replaying any backend operation or changing the newly opened text.
    for (const [id, record] of records.reverse()) {
      if (!record.undone) continue;
      const tr = this.step(target, id, false);
      if (tr) target.dispatch(tr);
    }
    return () => this.targets.delete(target);
  }

  extension(target: WorkspaceHistoryTarget): Extension {
    return [
      Prec.highest(
        keymap.of([
          { key: "Mod-z", run: () => this.busy },
          { key: "Mod-Shift-z", run: () => this.busy },
          { key: "Mod-y", run: () => this.busy },
          historyLayoutFallback(() => this.busy),
        ]),
      ),
      Prec.highest(
        EditorView.domEventHandlers({
          beforeinput: (event) => {
            if (this.busy && (event.inputType === "historyUndo" || event.inputType === "historyRedo")) {
              event.preventDefault();
              return true;
            }
            return false;
          },
        }),
      ),
      invertedEffects.of((tr) =>
        tr.effects.filter((e) => e.is(marker)).map((e) => marker.of({ id: e.value.id, redo: !e.value.redo })),
      ),
      // History commands disable transaction filters. An extender observes the
      // effect-only history step, including native beforeinput and direct CM undo.
      EditorState.transactionExtender.of((tr) => {
        if (!this.moving && (tr.isUserEvent("undo") || tr.isUserEvent("redo"))) {
          const entry = tr.effects.find((e) => e.is(marker));
          if (entry)
            void this.run(entry.value.id, entry.value.redo, target).catch((error: unknown) => {
              this.notify({
                level: "error",
                title: "Cannot undo refactoring",
                body: String(error instanceof Error ? error.message : error),
              });
            });
        }
        return null;
      }),
      EditorState.changeFilter.of((tr) => !this.busy || this.following || isExternalChange(tr)),
    ];
  }

  private mark(target: WorkspaceHistoryTarget, id: number) {
    target.dispatch(
      target.state().update({
        effects: marker.of({ id, redo: true }),
        annotations: [isolateHistory.of("full"), workspaceEditMarker.of(id)],
      }),
    );
  }

  /** Inspect the next history step without dispatching it or starting another request. */
  private step(target: WorkspaceHistoryTarget, id: number, forward: boolean): Transaction | null {
    let result: Transaction | null = null;
    this.moving = true;
    try {
      (forward ? redo : undo)({
        state: target.state(),
        dispatch: (tr) => {
          if (tr.effects.some((e) => e.is(marker) && e.value.id === id && e.value.redo === forward)) result = tr;
        },
      });
    } finally {
      this.moving = false;
    }
    return result;
  }

  /** The follow-up edits each affected editor recorded for refactoring `id`. */
  private followUps(id: number, paths: string[]): Array<[WorkspaceHistoryTarget, WorkspaceEditFollowUp]> {
    const out: Array<[WorkspaceHistoryTarget, WorkspaceEditFollowUp]> = [];
    for (const target of this.targets) {
      if (!this.affects(paths, target.path)) continue;
      const state = target.state();
      for (const lookup of state.facet(workspaceEditFollowUps)) {
        const followUp = lookup(state, id);
        if (followUp) {
          out.push([target, followUp]);
          break;
        }
      }
    }
    return out;
  }

  /** Applies a follow-up edit (or its revert) as a local, synced edit outside the undo history. */
  private applyFollowUp(target: WorkspaceHistoryTarget, changes: WorkspaceEditFollowUp["changes"]) {
    if (target.state().doc.length !== changes.length) return;
    this.following = true;
    try {
      target.dispatch(
        target.state().update({ changes, annotations: Transaction.addToHistory.of(false), scrollIntoView: false }),
      );
    } finally {
      this.following = false;
    }
  }

  async run(id: number, forward = false, source?: WorkspaceHistoryTarget): Promise<void> {
    if (this.busy) throw new Error("A refactoring history operation is in progress");
    if (!source) {
      // Finish an in-place rename still open after the refactoring: its edits become follow-ups.
      for (const target of this.targets)
        target.dispatch(target.state().update({ effects: settleWorkspaceEdit.of(id) }));
      await Promise.resolve();
    }
    this.busy = true;
    let reverted: Array<[WorkspaceHistoryTarget, WorkspaceEditFollowUp]> = [];
    try {
      // Yield before reading a source: its marker transaction is still being built.
      await this.synced();
      if (this.project !== projectSession()) throw new Error("The project for this refactoring is no longer open");
      const record = this.records.get(id);
      if (!record || record.undone !== forward) throw new Error("The refactoring can no longer be undone");
      const targets = [...this.targets].filter((t) => t !== source && this.affects(record.paths, t.path));
      for (const target of targets)
        if (!this.step(target, id, forward))
          throw new Error("Undo newer editor changes before undoing this refactoring");
      const followUps = this.followUps(id, record.paths);
      if (!forward) {
        // The backend restores the files only while they hold the refactoring's own text.
        for (const [target, followUp] of followUps)
          if (!target.state().doc.eq(followUp.end))
            throw new Error("Undo newer editor changes before undoing this refactoring");
        for (const [target, followUp] of followUps) this.applyFollowUp(target, followUp.revert);
        reverted = followUps;
        await this.synced();
      }
      await withEditorsFollowing(
        async () => {
          await call(forward ? commands.redoWorkspaceEdit(id) : commands.undoWorkspaceEdit(id));
          reverted = [];
          await this.synced();
          for (const target of targets) {
            if (!this.targets.has(target)) continue;
            const tr = this.step(target, id, forward);
            if (tr) target.dispatch(tr);
          }
          if (forward)
            for (const [target, followUp] of followUps)
              if (this.targets.has(target)) this.applyFollowUp(target, followUp.changes);
          // Editors reopened at moved paths build their history from the record: settle it first.
          record.undone = !forward;
        },
        () => (forward ? record.moves : reversedMoves(record.moves)),
        { save: false },
      );
      _emitWorkspaceEditHistory({ id, undone: record.undone });
    } catch (error) {
      // A refused backend restore puts the follow-up edits back as well.
      for (const [target, followUp] of reverted)
        if (this.targets.has(target)) this.applyFollowUp(target, followUp.changes);
      // A refused backend restore must leave the initiating editor's history intact.
      if (source && this.targets.has(source)) {
        const tr = this.step(source, id, !forward);
        if (tr) source.dispatch(tr);
      }
      throw error;
    } finally {
      this.busy = false;
    }
  }
}
