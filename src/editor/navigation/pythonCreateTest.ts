/** Create Test for a Python module: choose where and what to test, then write pytest or unittest stubs. */
import { EditorSelection } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { editorsFor, useEditorRegistry, type EditorDocContext, type TextEditorHandle } from "@/editor/api";
import { readFileLines } from "@/editor/lsp/files";
import { showHint } from "@/editor/lsp/hint";
import { chooseMembers, type ChooserMember } from "@/editor/lsp/memberChooser";
import { offsetToPos } from "@/editor/lsp/positions";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename, samePath, useProject } from "@/platform/project";
import { currentRoots } from "@/platform/projectRoots";
import { pythonTestRunner } from "@/platform/pythonTestRunner";
import { editorService, useContributions } from "@/workbench/contributions";
import { choosePythonTest, PYTHON_CREATE_TEST_DIALOG_ID, type PythonTestDialogResult } from "./pythonTestDialogStore";
import {
  pytestStubEdit,
  pythonImportPath,
  pythonTestClassConflict,
  pythonTestDefaults,
  pythonTestFilePath,
  pythonTestProblem,
  pythonTestSubjects,
  subjectsAtLine,
  unittestStubEdit,
} from "./pythonTests";

/** The text editor of `path` once its tab has mounted one (opening a file resolves before that). */
function editorOf(path: string, timeoutMs = 5000): Promise<TextEditorHandle | null> {
  const now = editorsFor(path)[0];
  if (now) return Promise.resolve(now);
  return new Promise((resolve) => {
    const done = (handle: TextEditorHandle | null) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(handle);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    const unsubscribe = useEditorRegistry.subscribe(() => {
      const handle = editorsFor(path)[0];
      if (handle) done(handle);
    });
  });
}

export async function createPythonTest(
  view: EditorView,
  ctx: EditorDocContext,
  { existing, path }: { existing: string | null; path: string },
): Promise<void> {
  const subjects = pythonTestSubjects(await call(commands.docOutline(ctx.doc)));
  if (!subjects.length) return showHint(view, "No functions or methods to test");
  const caretLine = offsetToPos(view.state.doc, view.state.selection.main.head).line;
  const preselected = new Set(subjectsAtLine(subjects, caretLine).map((s) => s.id));
  const file = basename(ctx.path);
  const title = tx`Create Test for ${file}`;
  const members: ChooserMember[] = subjects.map((s) => ({
    id: s.id,
    label: `${s.name}()`,
    icon: s.cls ? "symbol-method" : "symbol-function",
    group: s.cls ?? file,
    groupIcon: s.cls ? "class" : "file",
    checked: preselected.has(s.id),
  }));
  let existingText: string | null = null;
  if (existing && pythonTestRunner() === "auto") {
    existingText = (await readFileLines(existing).catch(() => null))?.join("\n") ?? null;
  }
  const defaults = pythonTestDefaults(ctx.path, existing, path, existingText);
  let choice: PythonTestDialogResult | null = null;
  if (useContributions.getState().overlays.has(PYTHON_CREATE_TEST_DIALOG_ID)) {
    choice = await choosePythonTest(view, { title, defaults, members });
  } else {
    // A host without the dialog overlay keeps the member chooser and the default framework's stubs.
    const ids = await chooseMembers(view, { title, members });
    choice = ids?.length ? { ...defaults, selected: ids } : null;
  }
  if (!choice) return;
  const selected = new Set(choice.selected);
  const chosen = subjects.filter((s) => selected.has(s.id));
  if (!chosen.length) return;
  const problem = pythonTestProblem(choice, chosen.length);
  if (problem) return showHint(view, problem);

  const target = pythonTestFilePath(choice.directory, choice.fileName);
  // Go to Test found `existing`; any other target is new (a file created meanwhile is used as it is).
  if (!existing || !samePath(target, existing)) await call(commands.fsCreateFile(target)).catch(() => undefined);
  await editorService().openFile(target, { focus: true });
  const editor = await editorOf(target);
  if (!editor || editor.view.state.readOnly) return showHint(view, "The test file can't be edited");
  const root = useProject.getState().project?.root ?? null;
  const sourceRoots = currentRoots()
    .filter((r) => r.kind === "source" && r.path)
    .map((r) => `${root}/${r.path}`);
  const module = pythonImportPath(ctx.path, root, root ? sourceRoots : []);
  const state = editor.view.state;
  const text = state.doc.toString();
  if (choice.framework === "unittest" && pythonTestClassConflict(text, choice.className.trim())) {
    return showHint(
      editor.view,
      tx`A class named ${choice.className.trim()} already exists and is not a unittest.TestCase`,
    );
  }
  const unit = state.facet(indentUnit);
  const edit =
    choice.framework === "unittest"
      ? unittestStubEdit(text, module, chosen, choice.className.trim(), unit)
      : pytestStubEdit(text, module, chosen, unit);
  if (!edit) return showHint(editor.view, "The chosen tests already exist");
  editor.view.dispatch({
    changes: edit.changes,
    selection: EditorSelection.cursor(edit.caret),
    scrollIntoView: true,
    userEvent: "input",
  });
  editor.view.focus();
}
