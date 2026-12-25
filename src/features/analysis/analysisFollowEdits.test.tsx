import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Diagnostic, DuplicatesReport, Fragment, InspectEvent } from "@/platform/ipc";
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { openTestEditor } from "@/test/editorController";
import { provideToolWindowService } from "@/workbench/contributions";

const PATH = "/p/a.ts";
const TEXT = "zero;\nfirst;\nsecond;\n{\n}\nthird;\n{\n}\n";
let editor: Awaited<ReturnType<typeof openTestEditor>>;
const mock = vi.hoisted(() => ({ channel: null as unknown, report: null as unknown }));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (result: unknown) => result,
    commands: {
      ...real.commands,
      cancelRequest: async () => null,
      inspectCode: async (_id: number, _scope: unknown, channel: unknown) => void (mock.channel = channel),
      analysisLocateDuplicates: () => mock.report,
    },
  };
});

const { emitLocalIdeEvent } = await import("@/platform/ipc");
const { activate } = await import("./index");
const { resetInspection, runInspection, useInspection } = await import("./inspect");
const { InspectionView } = await import("./InspectionView");
const { locateDuplicates, showDuplicatesDiff, useDuplicates } = await import("./duplicates");
const { DuplicatesView } = await import("./DuplicatesView");

const scope = { kind: "project" as const, directory: "" };
const send = (event: InspectEvent) =>
  act(() => (mock.channel as { onmessage: (e: InspectEvent) => void }).onmessage(event));
const problem = (line: number, message: string): Diagnostic => ({
  range: { start: { line, col: 0 }, end: { line, col: 4 } },
  severity: "error",
  message,
  source: "ts",
  code: "1",
  unnecessary: false,
  deprecated: false,
});
async function inspect() {
  await runInspection(scope);
  await waitFor(() => expect(mock.channel).not.toBeNull());
}
const found = () =>
  send({
    type: "file",
    done: 1,
    file: { path: PATH, relPath: "a.ts", diagnostics: [problem(1, "one"), problem(2, "two")] },
  });
const finish = () =>
  send({ type: "done", summary: { files: 1, problems: 2, skipped: 0, failed: 0, cancelled: false, elapsedMs: 0 } });
const fragment = (line: number): Fragment => ({
  path: PATH,
  relPath: "a.ts",
  range: { start: { line, col: 0 }, end: { line: line + 2, col: 1 } },
  text: TEXT.split("\n")
    .slice(line, line + 3)
    .join("\n"),
});
const report = (): DuplicatesReport => ({
  groups: [{ tokens: 60, lines: 3, language: "typescript", fragments: [fragment(2), fragment(5)] }],
  files: 1,
  tokens: 100,
  truncated: false,
  cancelled: false,
  elapsedMs: 0,
});
const row = (name: RegExp) => screen.getByRole("treeitem", { name });
const undoPrepend = () => editor.view().dispatch({ changes: { from: 0, to: 5 } });

beforeEach(async () => {
  mock.channel = null;
  mock.report = report();
  editor = await openTestEditor({ [PATH]: TEXT });
  provideToolWindowService({ show: () => {}, hide: () => {} } as never);
});

afterEach(() => {
  cleanup();
  editor.controller.stop();
  resetInspection();
  useRemote.setState({ session: null });
  useProject.setState({ project: null, settings: null });
});

it("opens a problem at its code after lines were added above it", async () => {
  await inspect();
  found();
  // Before the results are shown: they are followed from their arrival.
  editor.prepend("// 1\n// 2\n");
  finish();
  render(<InspectionView />);
  fireEvent.mouseDown(row(/two/), { button: 0 });
  fireEvent.doubleClick(row(/two/));
  await waitFor(() => expect(editor.atCaret()).toBe("second;"));
  await waitFor(() => expect(row(/two/)).toHaveTextContent(":5"));
  expect(screen.getByLabelText("Inspection details")).toHaveTextContent("a.ts:5:1");
});

it("follows problems whose severity the profile changed", async () => {
  const dispose = activate();
  await inspect();
  found();
  finish();
  editor.prepend("// 1\n");
  act(() =>
    useProject.setState({ settings: { inspections: { default: { "lsp:ts": { severity: "warning" } } } } } as never),
  );
  render(<InspectionView />);
  fireEvent.doubleClick(row(/two/));
  await waitFor(() => expect(editor.atCaret()).toBe("second;"));
  dispose();
});

it("keeps the lines of problems reported while their file was edited", async () => {
  await inspect();
  editor.prepend("// 1\n");
  // Found before the edit: once it is taken back they are right again.
  found();
  finish();
  undoPrepend();
  render(<InspectionView />);
  fireEvent.doubleClick(row(/two/));
  await waitFor(() => expect(editor.atCaret()).toBe("second;"));
});

it.each([
  ["right after the edit", 0, false, false],
  ["right after the edit, with a report that can be an older one", 1000, true, false],
  ["before the server reported again", 5000, false, false],
  ["after the server reported again", 5000, true, true],
  ["long after an edit the server had nothing new to report for", 11_000, false, true],
])(
  "follows a problem only when it is from the text it is shown in: inspected %s",
  async (_name, age, reported, follows) => {
    const dispose = activate();
    const now = vi.spyOn(performance, "now");
    editor.prepend("// 1\n");
    if (reported) emitLocalIdeEvent({ type: "diagnostics", path: PATH, source: "tsserver", items: [] });
    now.mockReturnValue(performance.now() + age);
    await inspect();
    // The old lines unless the server has seen the edit.
    const line = follows ? 3 : 2;
    send({
      type: "file",
      done: 1,
      file: { path: PATH, relPath: "a.ts", diagnostics: [{ ...problem(line, "two"), server: "tsserver" }] },
    });
    finish();
    now.mockRestore();
    undoPrepend();
    render(<InspectionView />);
    fireEvent.doubleClick(row(/two/));
    await waitFor(() => expect(editor.atCaret()).toBe("second;"));
    dispose();
  },
);

it("follows duplicates found while their file was edited after them", async () => {
  const addBelow = () => {
    const { doc } = editor.view().state;
    editor.view().dispatch({ changes: { from: doc.line(3).to, insert: " // end" } });
    editor.view().dispatch({ changes: { from: doc.length + 7, insert: "// end\n" } });
  };
  let answer!: (r: DuplicatesReport) => void;
  mock.report = new Promise((resolve) => (answer = resolve));
  const run = locateDuplicates(scope, { minTokens: 60, anonymizeIdentifiers: true, anonymizeLiterals: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  addBelow();
  answer(report());
  await run;
  editor.prepend("// 1\n");
  render(<DuplicatesView />);
  fireEvent.click(screen.getAllByTitle("Open in editor")[1]!);
  await waitFor(() => expect(editor.atCaret()).toBe("third;"));
});

it("opens and numbers duplicates at their code after lines were added above them", async () => {
  await locateDuplicates(scope, { minTokens: 60, anonymizeIdentifiers: true, anonymizeLiterals: true });
  const { container } = render(<DuplicatesView />);
  editor.prepend("// 1\n// 2\n");
  fireEvent.click(screen.getAllByTitle("Open in editor")[1]!);
  await waitFor(() => expect(editor.atCaret()).toBe("third;"));
  await waitFor(() => expect(screen.getAllByTitle("Open in editor")[1]).toHaveTextContent("8–10"));
  expect(container.querySelector("pre")!.textContent).toBe("5second;6{7}");
  // A line added inside the first one, and typing right after its end.
  const at = editor.view().state.doc.line(6);
  editor.view().dispatch({ changes: { from: at.to, insert: "\nmore;" } });
  const end = editor.view().state.doc.line(8);
  editor.view().dispatch({ changes: { from: end.to, insert: "\nnext;" } });
  fireEvent.doubleClick(screen.getAllByRole("treeitem")[0]!);
  await waitFor(() => expect(row(/:5–8/)).toBeInTheDocument());
  expect(screen.getAllByTitle("Open in editor")[0]).toHaveTextContent("5–8");
  // The text beside it is as it was found, its lines numbered as they are now.
  expect(container.querySelector("pre")!.textContent).toBe("5second;6{8}");
  const compared = vi.fn();
  const dispose = registerActions([{ id: "diff.compareTexts", title: "", run: ({ arg }) => compared(arg) }]);
  await showDuplicatesDiff();
  expect(compared.mock.calls[0]![0].title).toBe("a.ts:5 ↔ a.ts:10");
  dispose();
});

it("numbers a duplicate's lines as its title does after its file was closed and opened again", async () => {
  await locateDuplicates(scope, { minTokens: 60, anonymizeIdentifiers: true, anonymizeLiterals: true });
  const { container } = render(<DuplicatesView />);
  fireEvent.click(screen.getAllByTitle("Open in editor")[0]!);
  const title = () => screen.getAllByTitle("Open in editor")[0];
  const reopen = async () => {
    await editor.controller.manager.saveAll("explicit");
    await editor.controller.closePath(PATH);
    await editor.controller.openFile(PATH);
    editor.controller.activeSlot!.mount(document.createElement("div"));
  };
  act(() => editor.view().dispatch({ changes: { from: editor.view().state.doc.line(4).to, insert: "\nmore;" } }));
  await waitFor(() => expect(title()).toHaveTextContent("3–6"));
  await act(reopen);
  act(() => editor.view().dispatch({ changes: { from: editor.view().state.doc.length, insert: "// end" } }));
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(title()).toHaveTextContent("3–6");
  expect(container.querySelector("pre")!.textContent).toBe("3second;4{6}");
  await act(reopen);
  act(() => editor.prepend("// 1\n"));
  await waitFor(() => expect(title()).toHaveTextContent("4–7"));
  expect(container.querySelector("pre")!.textContent).toBe("4second;5{7}");
});

it("keeps the lines of duplicates found while their file was edited", async () => {
  let answer!: (r: DuplicatesReport) => void;
  mock.report = new Promise((resolve) => (answer = resolve));
  const run = locateDuplicates(scope, { minTokens: 60, anonymizeIdentifiers: true, anonymizeLiterals: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  editor.prepend("// 1\n");
  answer(report());
  await run;
  undoPrepend();
  render(<DuplicatesView />);
  fireEvent.click(screen.getAllByTitle("Open in editor")[1]!);
  await waitFor(() => expect(editor.atCaret()).toBe("third;"));
});

it("forgets the results of another host whose project has the same path", async () => {
  const session = (host: string) =>
    ({ root: "/p", host, target: { kind: "ssh", config: host }, commands: [] }) as never;
  const project = () => ({ root: "/p", name: "p" }) as never;
  useRemote.setState({ session: session("one") });
  useProject.setState({ project: project() });
  const dispose = activate();
  await inspect();
  found();
  finish();
  await locateDuplicates(scope, { minTokens: 60, anonymizeIdentifiers: true, anonymizeLiterals: true });
  // The same host again, after the connection was lost: the results stay.
  useRemote.setState({ session: session("one") });
  useProject.setState({ project: project() });
  expect(useInspection.getState().files.size).toBe(1);
  expect(useDuplicates.getState().report).not.toBeNull();
  useRemote.setState({ session: session("two") });
  useProject.setState({ project: project() });
  expect(useInspection.getState().files.size).toBe(0);
  expect(useDuplicates.getState().report).toBeNull();
  dispose();
});
