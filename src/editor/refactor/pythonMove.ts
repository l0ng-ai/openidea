/**
 * Move… (F6) for the top-level functions, classes and variables of a Python module: the dialog
 * (`PythonMoveDialog.tsx`) picks them and the destination file, the backend computes the edit.
 */
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { create } from "zustand";
import type { ServerRefactored } from "@/bindings";
import { whenSynced } from "@/editor/api";
import { docOf, isUnavailable, lspRequest } from "@/editor/lsp/lsp";
import { offsetToPos } from "@/editor/lsp/positions";
import { showHint } from "@/editor/lsp/hint";
import { openPopup } from "@/editor/lsp/popupStore";
import { summarizeWorkspaceEdit } from "@/editor/lsp/workspaceEdit";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { IpcError, commands, isCancelled, unavailableText } from "@/platform/ipc";
import { projectRelative } from "@/platform/projectRoots";
import { cannotPerform } from "./catalog";
import { applyEdit, cancellable, confirmProblems } from "./signature";

export interface MovableSymbol {
  name: string;
  kind: "function" | "class" | "variable";
  /** The caret is in it. */
  selected: boolean;
}

export interface PythonMoveRequest {
  seq: number;
  view: EditorView;
  doc: number;
  /** The document the symbols were read from. */
  text: Text;
  /** The source file, relative to the project. */
  file: string;
  symbols: MovableSymbol[];
}

export const usePythonMoveDialog = create<{ request: PythonMoveRequest | null }>(() => ({ request: null }));
let seq = 0;
let running: AbortController | null = null;

function errorText(e: unknown): string {
  if (isUnavailable(e)) return unavailableText(e, "No language server available");
  return e instanceof Error ? e.message : String(e);
}

/** Why the move can't be submitted yet, or null. */
export function moveProblem(source: string, destination: string, count: number): string | null {
  if (!count) return "Select the elements to move";
  if (!destination.endsWith(".py")) return "The destination must be a .py file";
  if (destination === source) return "The destination is the file itself";
  return null;
}

/** Move…: reads the module's movable names, then opens the dialog. */
export async function startPythonMove(view: EditorView): Promise<void> {
  const ctx = docOf(view);
  if (!ctx) return;
  running?.abort();
  const run = (running = new AbortController());
  await whenSynced(view);
  const state = view.state;
  const args = JSON.stringify({ line: offsetToPos(state.doc, state.selection.main.head).line });
  try {
    const found = await cancellable(run.signal, (id, wanted) =>
      lspRequest(() => commands.lspJavaMoveDestinations(id, ctx.doc, "python", args), wanted),
    );
    if (run.signal.aborted || view.state.doc !== state.doc) return;
    usePythonMoveDialog.setState({
      request: {
        seq: ++seq,
        view,
        doc: ctx.doc,
        text: state.doc,
        file: projectRelative(ctx.path) ?? ctx.path,
        symbols: found.map((json) => JSON.parse(json) as MovableSymbol),
      },
    });
  } catch (e) {
    if (isCancelled(e) || run.signal.aborted) return;
    if (e instanceof IpcError && e.data?.type === "tool" && e.data.missing) {
      void executeAction("tools.promptInstall", { name: e.data.tool, refactoring: "Move" });
    }
    showHint(view, cannotPerform(errorText(e)));
  } finally {
    if (running === run) running = null;
  }
}

export type MoveOutcome = { status: "done" } | { status: "stay"; error?: string };

/** Checks the move, confirms its problems and applies the edit, or previews it with `preview`. */
export async function movePythonSymbols(
  request: PythonMoveRequest,
  names: readonly string[],
  destination: string,
  preview: boolean,
  /** The dialog closed: nothing is confirmed, previewed or applied any more. */
  signal?: AbortSignal,
): Promise<MoveOutcome> {
  const { view } = request;
  if (view.state.doc !== request.text) return { status: "stay", error: "The file changed; open the dialog again" };
  const args = JSON.stringify({ names, file: destination });
  let confirmation: string | null = null;
  let moved: ServerRefactored;
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- sync before each confirmation round
      await whenSynced(view);
      const token: string | null = confirmation;
      // oxlint-disable-next-line no-await-in-loop -- request carries the previous confirmation
      moved = await cancellable(signal, (id, wanted) =>
        lspRequest(() => commands.lspJavaMove(id, request.doc, "python", args, token), wanted),
      );
      if (signal?.aborted) return { status: "stay" };
      if (!moved.confirmation) break;
      // oxlint-disable-next-line no-await-in-loop -- the confirmation gates the next request
      if (!(await confirmProblems(moved.problems.map((p) => p.message))) || signal?.aborted) return { status: "stay" };
      confirmation = moved.confirmation;
    }
  } catch (e) {
    if (isCancelled(e) || signal?.aborted) return { status: "stay" };
    return { status: "stay", error: errorText(e) };
  }
  const edit = moved.edit;
  const summary = edit && summarizeWorkspaceEdit(edit);
  if (!edit || !summary?.files) return { status: "stay", error: "Nothing to change" };
  if (preview) {
    openPopup({
      kind: "preview",
      title: tx`Move`,
      summary,
      confirmLabel: "Do Refactor",
      onConfirm: () => void applyEdit(view, edit),
    });
  } else {
    await applyEdit(view, edit, signal);
  }
  return { status: "done" };
}
