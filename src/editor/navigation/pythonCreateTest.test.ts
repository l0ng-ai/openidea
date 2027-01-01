import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { commands, type OutlineItem } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { _addEditor, _removeEditor, type EditorDocContext, type TextEditorHandle } from "@/editor/api";
import {
  provideEditorService,
  useContributions,
  type EditorService,
  type OverlayContribution,
} from "@/workbench/contributions";
import { createPythonTest } from "./pythonCreateTest";
import { PYTHON_CREATE_TEST_DIALOG_ID } from "./pythonTestDialogStore";
import type { PythonTestSettings } from "./pythonTests";

const hint = vi.hoisted(() => ({ showHint: vi.fn() }));
vi.mock("@/editor/lsp/hint", () => hint);
const files = vi.hoisted(() => ({ readFileLines: vi.fn() }));
vi.mock("@/editor/lsp/files", async (orig) => ({
  ...(await orig<object>()),
  readFileLines: files.readFileLines,
}));
const chooser = vi.hoisted(() => ({ chooseMembers: vi.fn() }));
vi.mock("@/editor/lsp/memberChooser", async (orig) => ({
  ...(await orig<object>()),
  chooseMembers: chooser.chooseMembers,
}));
const dialog = vi.hoisted(() => ({ choosePythonTest: vi.fn() }));
vi.mock("./pythonTestDialogStore", async (orig) => ({
  ...(await orig<object>()),
  choosePythonTest: dialog.choosePythonTest,
}));

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const range = (from: number, to: number) => ({ start: { line: from, col: 0 }, end: { line: to, col: 0 } });
const item = (name: string, kind: OutlineItem["kind"], from: number, to: number, children: OutlineItem[] = []) =>
  ({ name, kind, detail: null, range: range(from, to), selection_range: range(from, from), children }) as OutlineItem;

const OUTLINE = [
  item("TaskList", "class", 0, 3, [item("add", "method", 1, 2), item("pending", "method", 3, 4)]),
  item("parse", "function", 5, 6),
];
const SRC = "class TaskList:\n    def add(self):\n        pass\n\n\ndef parse():\n    pass\n";
const ctx: EditorDocContext = {
  doc: 1,
  path: "/p/src/tasks/models.py",
  language: "python",
  uiMode: "Python",
  readOnly: false,
};
const defaults: PythonTestSettings = {
  directory: "/p/tests/tasks",
  fileName: "test_models.py",
  className: "TestModels",
  framework: "pytest",
};
const MEMBERS = [
  { id: "TaskList.add", label: "add()", icon: "symbol-method", group: "TaskList", groupIcon: "class", checked: true },
  {
    id: "TaskList.pending",
    label: "pending()",
    icon: "symbol-method",
    group: "TaskList",
    groupIcon: "class",
    checked: false,
  },
  { id: "parse", label: "parse()", icon: "symbol-function", group: "models.py", groupIcon: "file", checked: false },
];

const views: EditorView[] = [];
const handles: TextEditorHandle[] = [];
let savedOverlays: Map<string, OverlayContribution>;

function sourceView() {
  const view = new EditorView({
    state: EditorState.create({ doc: SRC, selection: EditorSelection.cursor(SRC.indexOf("def add")) }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function editorFor(path: string, doc = "", readOnly = false) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [indentUnit.of("    "), EditorState.readOnly.of(readOnly)],
    }),
    parent: document.body,
  });
  views.push(view);
  const handle: TextEditorHandle = {
    view,
    ctx: { doc: 2, path, language: "python", uiMode: "Python", readOnly },
  };
  handles.push(handle);
  return handle;
}

/** An editor service whose openFile mounts `doc` at `path`, as the editor tab does. */
function serveFile(doc = "", readOnly = false) {
  const opened: TextEditorHandle[] = [];
  const openFile = vi.fn(async (path: string) => {
    const handle = editorFor(path, doc, readOnly);
    opened.push(handle);
    _addEditor(handle);
  });
  provideEditorService({ openFile } as unknown as EditorService);
  return { openFile, opened };
}

function withOverlay() {
  useContributions.setState({
    overlays: new Map<string, OverlayContribution>([
      [PYTHON_CREATE_TEST_DIALOG_ID, { id: PYTHON_CREATE_TEST_DIALOG_ID, component: () => null }],
    ]),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  hint.showHint.mockReset();
  files.readFileLines.mockReset();
  files.readFileLines.mockResolvedValue(null);
  chooser.chooseMembers.mockReset();
  dialog.choosePythonTest.mockReset();
  savedOverlays = useContributions.getState().overlays;
  useContributions.setState({ overlays: new Map() });
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: false, settings: {} } as never,
    settings: {} as never,
  });
  useProjectRoots.setState({
    root: "/p",
    detected: [{ path: "src", kind: "source", detectedFrom: null }],
    attached: [],
    linkedModules: [],
    librariesListed: false,
  });
  vi.spyOn(commands, "docOutline").mockResolvedValue(ok(OUTLINE));
  vi.spyOn(commands, "fsCreateFile").mockResolvedValue(ok(null));
});

afterEach(() => {
  handles.splice(0).forEach((handle) => _removeEditor(handle));
  views.splice(0).forEach((view) => view.destroy());
  provideEditorService(undefined);
  useContributions.setState({ overlays: savedOverlays });
  vi.restoreAllMocks();
});

describe("createPythonTest", () => {
  it("shows the dialog with defaults and writes pytest stubs to the existing test file", async () => {
    withOverlay();
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, selected: ["TaskList.add"] });
    const { openFile, opened } = serveFile();
    const view = sourceView();
    const existing = "/p/tests/tasks/test_models.py";
    await createPythonTest(view, ctx, { existing, path: existing });

    expect(dialog.choosePythonTest).toHaveBeenCalledWith(view, {
      title: "Create Test for models.py",
      defaults,
      members: MEMBERS,
    });
    expect(commands.fsCreateFile).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledWith(existing, { focus: true });
    const doc = opened[0]!.view.state.doc.toString();
    expect(doc).toBe(
      `from tasks.models import TaskList\n\n\nclass TestTaskList:\n    def test_add(self):\n        assert False\n`,
    );
    expect(opened[0]!.view.state.selection.main.head).toBe(doc.indexOf("assert False"));
    expect(hint.showHint).not.toHaveBeenCalled();
  });

  it("defaults the dialog to an explicit unittest test runner setting", async () => {
    withOverlay();
    useProject.setState({ settings: { languages: { python: { testRunner: "unittest" } } } as never });
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, framework: "unittest", selected: ["parse"] });
    const { opened } = serveFile();
    const view = sourceView();
    await createPythonTest(view, ctx, { existing: null, path: "/p/tests/tasks/test_models.py" });
    expect(files.readFileLines).not.toHaveBeenCalled();
    expect(dialog.choosePythonTest).toHaveBeenCalledWith(view, {
      title: "Create Test for models.py",
      defaults: { ...defaults, framework: "unittest" },
      members: MEMBERS,
    });
    expect(opened[0]!.view.state.doc.toString()).toBe(
      `import unittest\nfrom tasks.models import parse\n\n\nclass TestModels(unittest.TestCase):\n    def test_parse(self):\n        assert False\n`,
    );
  });

  it("keeps pytest for an explicit pytest setting despite an existing unittest file", async () => {
    withOverlay();
    useProject.setState({ settings: { languages: { python: { testRunner: "pytest" } } } as never });
    files.readFileLines.mockResolvedValue([
      "import unittest",
      "",
      "",
      "class TestModels(unittest.TestCase):",
      "    pass",
    ]);
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, selected: ["parse"] });
    serveFile();
    const view = sourceView();
    const existing = "/p/tests/tasks/test_models.py";
    await createPythonTest(view, ctx, { existing, path: existing });
    expect(files.readFileLines).not.toHaveBeenCalled();
    expect(dialog.choosePythonTest).toHaveBeenCalledWith(view, {
      title: "Create Test for models.py",
      defaults,
      members: MEMBERS,
    });
  });

  it("defaults the dialog to unittest for an existing unittest test file under Autodetect", async () => {
    withOverlay();
    files.readFileLines.mockResolvedValue([
      "import unittest",
      "",
      "from tasks.models import parse",
      "",
      "",
      "class TestModels(unittest.TestCase):",
      "    pass",
    ]);
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, framework: "unittest", selected: ["parse"] });
    const { opened } = serveFile();
    const view = sourceView();
    const existing = "/p/tests/tasks/test_models.py";
    await createPythonTest(view, ctx, { existing, path: existing });
    expect(files.readFileLines).toHaveBeenCalledWith(existing);
    expect(dialog.choosePythonTest).toHaveBeenCalledWith(view, {
      title: "Create Test for models.py",
      defaults: { ...defaults, framework: "unittest" },
      members: MEMBERS,
    });
    expect(opened[0]!.view.state.doc.toString()).toBe(
      `import unittest\nfrom tasks.models import parse\n\n\nclass TestModels(unittest.TestCase):\n    def test_parse(self):\n        assert False\n`,
    );
  });

  it("keeps pytest for an existing pytest test file under Autodetect", async () => {
    withOverlay();
    files.readFileLines.mockResolvedValue(["import pytest", "", "", "def test_other():", "    pass"]);
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, selected: ["parse"] });
    serveFile();
    const view = sourceView();
    const existing = "/p/tests/tasks/test_models.py";
    await createPythonTest(view, ctx, { existing, path: existing });
    expect(files.readFileLines).toHaveBeenCalledWith(existing);
    expect(dialog.choosePythonTest).toHaveBeenCalledWith(view, {
      title: "Create Test for models.py",
      defaults,
      members: MEMBERS,
    });
  });

  it("falls back to pytest when the existing test file is missing", async () => {
    withOverlay();
    files.readFileLines.mockResolvedValue(null);
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, selected: ["parse"] });
    serveFile();
    const view = sourceView();
    const existing = "/p/tests/tasks/test_models.py";
    await createPythonTest(view, ctx, { existing, path: existing });
    expect(files.readFileLines).toHaveBeenCalledWith(existing);
    expect(dialog.choosePythonTest).toHaveBeenCalledWith(view, {
      title: "Create Test for models.py",
      defaults,
      members: MEMBERS,
    });
  });

  it("falls back to pytest when reading the existing test file fails", async () => {
    withOverlay();
    files.readFileLines.mockRejectedValue(new Error("gone"));
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, selected: ["parse"] });
    serveFile();
    const view = sourceView();
    const existing = "/p/tests/tasks/test_models.py";
    await createPythonTest(view, ctx, { existing, path: existing });
    expect(files.readFileLines).toHaveBeenCalledWith(existing);
    expect(dialog.choosePythonTest).toHaveBeenCalledWith(view, {
      title: "Create Test for models.py",
      defaults,
      members: MEMBERS,
    });
  });

  it("creates the test file when it is new or differs from the existing file", async () => {
    withOverlay();
    dialog.choosePythonTest.mockResolvedValueOnce({ ...defaults, selected: ["parse"] });
    const first = serveFile();
    await createPythonTest(sourceView(), ctx, { existing: null, path: "/p/tests/tasks/test_models.py" });
    expect(commands.fsCreateFile).toHaveBeenCalledWith("/p/tests/tasks/test_models.py");
    expect(first.openFile).toHaveBeenCalledWith("/p/tests/tasks/test_models.py", { focus: true });

    vi.mocked(commands.fsCreateFile).mockClear();
    dialog.choosePythonTest.mockResolvedValueOnce({
      ...defaults,
      directory: "/p/tests/other",
      selected: ["parse"],
    });
    const second = serveFile();
    await createPythonTest(sourceView(), ctx, {
      existing: "/p/tests/tasks/test_models.py",
      path: "/p/tests/tasks/test_models.py",
    });
    expect(commands.fsCreateFile).toHaveBeenCalledWith("/p/tests/other/test_models.py");
    expect(second.openFile).toHaveBeenCalledWith("/p/tests/other/test_models.py", { focus: true });
  });

  it("writes unittest stubs into the dialog's class", async () => {
    withOverlay();
    dialog.choosePythonTest.mockResolvedValue({
      ...defaults,
      className: "TestCustom",
      framework: "unittest",
      selected: ["parse"],
    });
    const { opened } = serveFile();
    await createPythonTest(sourceView(), ctx, { existing: null, path: "/p/tests/tasks/test_models.py" });
    const doc = opened[0]!.view.state.doc.toString();
    expect(doc).toBe(
      `import unittest\nfrom tasks.models import parse\n\n\nclass TestCustom(unittest.TestCase):\n    def test_parse(self):\n        assert False\n`,
    );
    expect(opened[0]!.view.state.selection.main.head).toBe(doc.indexOf("assert False"));
  });

  it("falls back to the member chooser and pytest when the dialog overlay is absent", async () => {
    chooser.chooseMembers.mockResolvedValue(["parse"]);
    const { openFile, opened } = serveFile();
    const view = sourceView();
    await createPythonTest(view, ctx, { existing: null, path: "/p/tests/tasks/test_models.py" });
    expect(dialog.choosePythonTest).not.toHaveBeenCalled();
    expect(chooser.chooseMembers).toHaveBeenCalledWith(view, {
      title: "Create Test for models.py",
      members: MEMBERS,
    });
    expect(openFile).toHaveBeenCalledWith("/p/tests/tasks/test_models.py", { focus: true });
    expect(opened[0]!.view.state.doc.toString()).toBe(
      `from tasks.models import parse\n\n\ndef test_parse():\n    assert False\n`,
    );
  });

  it("does nothing when the member chooser is cancelled", async () => {
    chooser.chooseMembers.mockResolvedValue(null);
    const { openFile } = serveFile();
    await createPythonTest(sourceView(), ctx, { existing: null, path: "/p/tests/tasks/test_models.py" });
    expect(openFile).not.toHaveBeenCalled();
  });

  it("rejects a relative target directory before creating or opening the file", async () => {
    withOverlay();
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, directory: "tests", selected: ["parse"] });
    const { openFile } = serveFile();
    const view = sourceView();
    await createPythonTest(view, ctx, { existing: null, path: "/p/tests/tasks/test_models.py" });
    expect(commands.fsCreateFile).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(hint.showHint).toHaveBeenCalledWith(view, "Enter an absolute target directory");
  });

  it("hints when the chosen unittest class is not a TestCase", async () => {
    withOverlay();
    dialog.choosePythonTest.mockResolvedValue({
      ...defaults,
      fileName: "test_task.py",
      className: "TestTask",
      framework: "unittest",
      selected: ["parse"],
    });
    const doc = `from m import Task\n\n\nclass TestTask:\n    def test_existing(self):\n        pass\n`;
    const { openFile, opened } = serveFile(doc);
    await createPythonTest(sourceView(), ctx, {
      existing: "/p/tests/tasks/test_task.py",
      path: "/p/tests/tasks/test_task.py",
    });
    expect(commands.fsCreateFile).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledWith("/p/tests/tasks/test_task.py", { focus: true });
    expect(opened[0]!.view.state.doc.toString()).toBe(doc);
    expect(hint.showHint).toHaveBeenCalledWith(
      opened[0]!.view,
      "A class named TestTask already exists and is not a unittest.TestCase",
    );
  });

  it("waits for the opened test file's editor to mount", async () => {
    withOverlay();
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, selected: ["parse"] });
    let release!: () => void;
    const opening = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const openFile = vi.fn(async () => release());
    provideEditorService({ openFile } as unknown as EditorService);
    const pending = createPythonTest(sourceView(), ctx, {
      existing: null,
      path: "/p/tests/tasks/test_models.py",
    });
    await opening;
    await Promise.resolve();
    const handle = editorFor("/p/tests/tasks/test_models.py");
    _addEditor(handle);
    await pending;
    expect(handle.view.state.doc.toString()).toContain("def test_parse():");
  });

  it("hints when the opened test file cannot be edited", async () => {
    withOverlay();
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, selected: ["parse"] });
    const { opened } = serveFile("", true);
    const view = sourceView();
    await createPythonTest(view, ctx, { existing: null, path: "/p/tests/tasks/test_models.py" });
    expect(opened[0]!.view.state.doc.toString()).toBe("");
    expect(hint.showHint).toHaveBeenCalledWith(view, "The test file can't be edited");
  });

  it("hints when the chosen tests already exist", async () => {
    withOverlay();
    dialog.choosePythonTest.mockResolvedValue({ ...defaults, selected: ["parse"] });
    const doc = "from tasks.models import parse\n\n\ndef test_parse():\n    pass\n";
    const { opened } = serveFile(doc);
    await createPythonTest(sourceView(), ctx, {
      existing: "/p/tests/tasks/test_models.py",
      path: "/p/tests/tasks/test_models.py",
    });
    expect(opened[0]!.view.state.doc.toString()).toBe(doc);
    expect(hint.showHint).toHaveBeenCalledWith(opened[0]!.view, "The chosen tests already exist");
  });

  it("hints when the module has nothing to test", async () => {
    vi.mocked(commands.docOutline).mockResolvedValue(ok([]));
    const { openFile } = serveFile();
    const view = sourceView();
    await createPythonTest(view, ctx, { existing: null, path: "/p/tests/tasks/test_models.py" });
    expect(dialog.choosePythonTest).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(hint.showHint).toHaveBeenCalledWith(view, "No functions or methods to test");
  });
});
