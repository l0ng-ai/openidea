/**
 * Create Test dialog for a Python module: target directory, test file name, test class
 * name, framework (pytest / unittest) and the functions and methods to test.
 */
import type { EditorView } from "@codemirror/view";
import { create } from "zustand";
import type { ChooserMember } from "@/editor/lsp/memberChooser";
import type { PythonTestSettings } from "./pythonTests";

export interface PythonTestDialogRequest {
  seq: number;
  title: string;
  view: EditorView;
  defaults: PythonTestSettings;
  members: ChooserMember[];
  resolve: (result: PythonTestDialogResult | null) => void;
}

export interface PythonTestDialogResult extends PythonTestSettings {
  /** Ids of the chosen subjects, in list order. */
  selected: string[];
}

export const PYTHON_CREATE_TEST_DIALOG_ID = "editor-lsp.pythonCreateTestDialog";

export const usePythonCreateTestDialog = create<{ request: PythonTestDialogRequest | null }>(() => ({ request: null }));

let seq = 0;

export function choosePythonTest(
  view: EditorView,
  request: { title: string; defaults: PythonTestSettings; members: ChooserMember[] },
): Promise<PythonTestDialogResult | null> {
  usePythonCreateTestDialog.getState().request?.resolve(null);
  return new Promise((resolve) => {
    usePythonCreateTestDialog.setState({ request: { seq: ++seq, view, resolve, ...request } });
  });
}
