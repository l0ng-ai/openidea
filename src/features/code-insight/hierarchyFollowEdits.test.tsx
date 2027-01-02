import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ClassInheritance, HierarchyItem, OutlineItem } from "@/bindings";
import type { LazyComponent } from "@/ui/lazy";
import type { MemoryBackend } from "@/editor/core/backend";
import { whenSynced } from "@/editor/api";
import { forgetInheritanceGraph } from "@/editor/navigation/inheritanceGraph";
import { currentRange, resultAt } from "@/editor/resultPositions";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { openTestEditor } from "@/test/editorController";
import { provideToolWindowService } from "@/workbench/contributions";

const PATH = "/p/a.ts";
const OTHER = "/p/b.ts";
const CLASSES = "/p/c.ts";
const PYTHON = "/p/d.py";
const PYTHON_TEXT = "class Other: pass\nclass Base: pass\nclass Direct(Base): pass\nclass Unrelated(Other): pass\n";
const TEXT = "f()\ng() { f(); g() }\nh() { g(); k() }\n";
const OTHER_TEXT = "k() { h() }\n";
let editor: Awaited<ReturnType<typeof openTestEditor>>;
/** The texts at the positions the server was asked at. */
let asked: string[] = [];
/** Runs when the server has the request: what it returns is awaited before the answer goes out. */
let answering: (() => unknown) | null = null;
const AT_F = { doc: 1, path: PATH, line: 0, col: 0, word: "f" };
let caret = AT_F;

const backend = () => editor.controller.manager.backend as MemoryBackend;
const CLOSED_IDS = [PATH, OTHER, CLASSES];
const backendDoc = (id: number) =>
  [...backend().docs.values()].find((d) => d.path === (CLOSED_IDS[id - 9000] ?? backend().docs.get(id)?.path)) ?? {
    path: CLOSED_IDS[id - 9000]!,
    text: id === 9000 ? closedText : OTHER_TEXT,
  };
let closedText = TEXT;

const itemAt = (path: string, name: string, line: number, from: number, call = -1): HierarchyItem => {
  const at = { start: { line, col: from }, end: { line, col: from + name.length } };
  const called = { start: { line, col: call }, end: { line, col: call + 1 } };
  return {
    name,
    kind: "function",
    detail: null,
    path,
    range: at,
    selectionRange: at,
    fromRanges: call < 0 ? [] : [called],
  };
};

/** Callers in the backend's texts: the lines whose body calls the function named at `pos`. */
function callers(doc: number, pos: { line: number; col: number }) {
  const { path, text } = backendDoc(doc);
  const lines = text.split("\n");
  const name = /^\w+/.exec(lines[pos.line]?.slice(pos.col) ?? "")?.[0];
  asked.push(name ?? "nothing");
  const declared = lines.findIndex((l) => l.startsWith(`${name}(`));
  return {
    root: declared < 0 ? null : itemAt(path, name!, declared, 0),
    items: [backendDoc(9000), backendDoc(9001)].flatMap((file) =>
      file.text.split("\n").flatMap((l, line) => {
        const call = l.indexOf(`${name}()`, 4);
        return name && call > 0 ? [itemAt(file.path, l[0]!, line, 0, call)] : [];
      }),
    ),
  };
}

/** The lines `class X { m() }` of a text. */
const classes = (text: string) =>
  text.split("\n").flatMap((l, line) => {
    const name = /^class (\w+)/.exec(l)?.[1];
    return name ? [{ name, line, method: l.indexOf("m()") }] : [];
  });
const pythonClasses = (): ClassInheritance[] =>
  [...backend().docs.values()]
    .filter((d) => d.path === PYTHON)
    .flatMap((d) =>
      d.text.split("\n").flatMap((l, line) => {
        const [, name, base] = /^class (\w+)(?:\((\w+)\))?/.exec(l) ?? [];
        return name ? [{ path: PYTHON, name, line, col: 6, bases: base ? [base] : [] }] : [];
      }),
    );
function outline(doc: number): OutlineItem[] {
  return classes(backendDoc(doc).text).map(({ name, line, method }) => {
    const at = (from: number, to: number) => ({ start: { line, col: from }, end: { line, col: to } });
    const members = method < 0 ? [] : [{ name: "m()", kind: "method" as const, at: at(method, method + 1) }];
    return {
      name,
      detail: null,
      kind: "class",
      range: at(0, 40),
      selection_range: at(6, 6 + name.length),
      children: members.map((m) => ({
        name: m.name,
        detail: null,
        kind: m.kind,
        range: m.at,
        selection_range: m.at,
        children: [],
      })),
    };
  });
}

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (result: unknown) => result,
    commands: {
      ...real.commands,
      docOpen: async (path: string) => ({ id: 9000 + CLOSED_IDS.indexOf(path) }),
      docClose: async () => null,
      cancelRequest: async () => null,
      lspCallHierarchy: async (_id: number, doc: number, pos: { line: number; col: number }) => {
        const answer = callers(doc, pos);
        await answering?.();
        return { ...answer, incomplete: null };
      },
      lspRootedTypeHierarchy: async (_id: number, doc: number) => {
        if (backendDoc(doc).path !== PYTHON)
          return { root: null, items: classes(backendDoc(9002).text).map((c) => itemAt(CLASSES, c.name, c.line, 6)) };
        await answering?.();
        // The Python server knows no subtypes: the graph does.
        return { root: null, items: [] };
      },
      navInheritance: async () => pythonClasses(),
      navInheritanceOf: async () => pythonClasses(),
      docOutline: async (doc: number) => {
        const answer = outline(doc);
        await answering?.();
        return answer;
      },
    },
  };
});

vi.mock("./ipc", async (original) => ({
  ...(await original<typeof import("./ipc")>()),
  caretContext: () => ({ ...caret, view: editor.view() }),
}));

const { activate } = await import("./index");
const { HierarchyView } = await import("./HierarchyView");
const { loadChildren, refreshHierarchy, resetHierarchy, ROOT_ID, rootPlace, showHierarchy, useHierarchy } =
  await import("./hierarchy");

const children = (id = ROOT_ID) => useHierarchy.getState().children.get(id) ?? [];
const named = (name: string, id = ROOT_ID) => children(id).find((n) => n.item.name === name)!;
const row = (name: string) => screen.getByRole("treeitem", { name: new RegExp(`^${name}`) });

beforeEach(async () => {
  asked = [];
  answering = null;
  caret = AT_F;
  closedText = TEXT;
  editor = await openTestEditor({
    [PATH]: TEXT,
    [OTHER]: OTHER_TEXT,
    [CLASSES]: "class Child { m() }\nclass Next { }\n",
    [PYTHON]: PYTHON_TEXT,
  });
  provideToolWindowService({ show: () => {}, hide: () => {} } as never);
  editor.view().dispatch({ selection: { anchor: 0 } });
  useHierarchy.setState({ mode: "call", direction: "incoming" });
  forgetInheritanceGraph();
  await showHierarchy("call");
  expect(children().map((n) => n.item.name)).toEqual(["g"]);
  asked = [];
});

afterEach(() => {
  cleanup();
  resetHierarchy();
  editor.controller.stop();
  useRemote.setState({ session: null });
  useProject.setState({ project: null });
});

it("opens rows at their code after lines were added above them", async () => {
  render(<HierarchyView />);
  editor.prepend("// 1\n// 2\n");
  fireEvent.doubleClick(row("g"));
  await waitFor(() => expect(editor.atCaret()).toBe("f(); g() }"));
  fireEvent.doubleClick(row("f"));
  await waitFor(() => expect(editor.atCaret()).toBe("f()"));
  await waitFor(() => expect(row("g")).toHaveTextContent("a.ts:4"));
  expect(row("f")).toHaveTextContent("a.ts:3");
  expect(screen.getByTitle(/^g /).title).toMatch(/:4$/);
});

it.each(["sent", "not sent yet"])(
  "asks for the next level and refreshes at the moved code, with the edit %s",
  async (edit) => {
    editor.prepend("// 1\n");
    if (edit === "sent") await whenSynced(editor.view());
    await loadChildren(named("g"));
    expect(children(named("g").id).map((n) => [n.item.name, n.recursion])).toEqual([
      ["g", true],
      ["h", undefined],
    ]);
    refreshHierarchy();
    await waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
    expect(asked).toEqual(["g", "f"]);
    expect(children().map((n) => n.item.name)).toEqual(["g"]);
  },
);

it("refreshes at the moved code once the file is closed", async () => {
  editor.prepend("// 1\n");
  closedText = `// 1\n${TEXT}`;
  await editor.controller.manager.saveAll("explicit");
  await editor.controller.openFile(OTHER);
  await editor.controller.closePath(PATH);
  refreshHierarchy();
  await waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
  expect(asked).toEqual(["f"]);
});

it("keeps the lines of an answer given while its file was edited", async () => {
  answering = () => editor.prepend("// 1\n");
  await loadChildren(named("g"));
  answering = null;
  const { item } = named("h", named("g").id);
  render(<HierarchyView />);
  // The answer has the lines from before the edit; taking the edit back must not move it further.
  editor.view().dispatch({ changes: { from: 0, to: 5 } });
  useHierarchy.setState({ expanded: [ROOT_ID, named("g").id] });
  fireEvent.doubleClick(await screen.findByRole("treeitem", { name: /^h/ }));
  await waitFor(() => expect(editor.atCaret()).toBe("g(); k() }"));
  expect(item.selectionRange.start.line).toBe(2);
});

/** Loads the callers of `g` with the space after `h()`, between its name and its call, replaced meanwhile. */
async function loadWithEditInCaller() {
  answering = () => {
    const { from } = editor.view().state.doc.line(3);
    editor.view().dispatch({ changes: { from: from + 3, to: from + 4, insert: "\t" } });
  };
  await loadChildren(named("g"));
  answering = null;
  editor.prepend("// 1\n");
  render(<HierarchyView />);
  act(() => useHierarchy.setState({ expanded: [ROOT_ID, named("g").id] }));
  return screen.findByRole("treeitem", { name: /^h/ });
}

it("shows and opens a caller at one place when the edit during its request was between its name and the call", async () => {
  const caller = await loadWithEditInCaller();
  await waitFor(() => expect(row("f")).toHaveTextContent("a.ts:2"));
  expect(caller).toHaveTextContent("a.ts:3");
  fireEvent.doubleClick(caller);
  await waitFor(() => expect(editor.controller.activeSlot!.caret()).toMatchObject({ line: 2, col: 6 }));
});

it("follows a callee through an edit at the place of its call, which is in the caller's file", async () => {
  useHierarchy.setState({ direction: "outgoing" });
  const callee = await loadWithEditInCaller();
  await waitFor(() => expect(callee).toHaveTextContent("a.ts:4"));
  fireEvent.doubleClick(callee);
  await waitFor(() => expect(editor.controller.activeSlot!.caret()).toMatchObject({ line: 3, col: 0 }));
});

it.each([
  ["below it", TEXT.length, "// end\n"],
  ["at the end of its line", TEXT.length - 1, " // end"],
])("follows an answer given while its file was edited %s", async (_where, from, insert) => {
  answering = () => editor.view().dispatch({ changes: { from, insert } });
  await loadChildren(named("g"));
  answering = null;
  editor.prepend("// 1\n");
  await loadChildren(named("h", named("g").id));
  expect(asked).toEqual(["g", "h"]);
});

it("finds a recursion through another file with an edit not sent yet", async () => {
  await loadChildren(named("g"));
  const h = named("h", named("g").id);
  await loadChildren(h);
  const k = named("k", h.id);
  expect(k.item.path).toBe(OTHER);
  editor.prepend("// 1\n");
  await loadChildren(k);
  expect(children(k.id).map((n) => [n.item.name, n.recursion])).toEqual([["h", true]]);
});

it("marks the classes that define a method while their file is edited", async () => {
  await editor.controller.openFile(CLASSES);
  editor.controller.activeSlot!.mount(document.createElement("div"));
  answering = () => {
    answering = null;
    editor.prepend("// 1\n");
  };
  useHierarchy.setState({ mode: "method", root: { name: "Base", path: OTHER, line: 0, col: 0, method: "m()" } });
  refreshHierarchy();
  const presence = () => useHierarchy.getState().presence;
  await waitFor(() => expect(children().map((n) => presence().get(n.id))).toEqual(["defines", "absent"]));
  expect(children().map((n) => n.item.name)).toEqual(["Child", "Next"]);
});

it("keeps a method hierarchy's root on its class when an edit made while it opened is taken back", async () => {
  await editor.controller.openFile(CLASSES);
  editor.controller.activeSlot!.mount(document.createElement("div"));
  answering = () => {
    answering = null;
    editor.prepend("// 1\n");
  };
  caret = { doc: editor.view() && editor.controller.activeSlot!.model.doc, path: CLASSES, line: 0, col: 14, word: "m" };
  await showHierarchy("method");
  editor.view().dispatch({ changes: { from: 0, to: 5 } });
  const root = useHierarchy.getState().root!;
  expect(root.name).toBe("Child");
  expect(currentRange(rootPlace(root)).line).toBe(0);
});

it("lists a Python class's subtypes with edits not saved yet, also made while the server answers", async () => {
  await editor.controller.openFile(PYTHON);
  editor.controller.activeSlot!.mount(document.createElement("div"));
  caret = { doc: editor.controller.activeSlot!.model.doc, path: PYTHON, line: 1, col: 6, word: "Base" };
  useHierarchy.setState({ direction: "outgoing" });
  const shown = () => children().map((n) => [n.item.name, currentRange(resultAt(n.item.selectionRange)).line]);
  await showHierarchy("type");
  expect(shown()).toEqual([["Direct", 2]]);
  editor.prepend("# 1\n");
  refreshHierarchy();
  await waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
  expect(shown()).toEqual([["Direct", 3]]);
  answering = () => {
    answering = null;
    editor.prepend("# 2\n");
  };
  refreshHierarchy();
  await waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
  expect(shown().map(([name]) => name)).toEqual(["Direct"]);
  editor.view().dispatch({ changes: { from: 0, to: 8 } });
  refreshHierarchy();
  await waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
  expect(shown()).toEqual([["Direct", 2]]);
});

/** What opening the tool window does first. */
const preloadHierarchy = async () => {
  const { useContributions } = await import("@/workbench/contributions");
  const window = useContributions.getState().toolWindows.get("hierarchy")!;
  await (window.component as LazyComponent<{ id: string }>).preload();
};

it("closes the hierarchy of a local project when a host's at the same path is opened", async () => {
  const project = () => ({ root: "/p", name: "p" }) as never;
  useProject.setState({ project: project() });
  const dispose = activate();
  await preloadHierarchy();
  useProject.setState({ project: project() });
  expect(useHierarchy.getState().root).not.toBeNull();
  useRemote.setState({
    session: { root: "/p", host: "one", target: { kind: "ssh", config: "one" }, commands: [] } as never,
  });
  useProject.setState({ project: project() });
  expect(useHierarchy.getState().root).toBeNull();
  dispose();
});

it("drops an older answer that arrives after a newer one", async () => {
  let release!: () => void;
  answering = () => new Promise<void>((resolve) => (release = resolve));
  const older = loadChildren(named("g"));
  await waitFor(() => expect(asked).toEqual(["g"]));
  const releaseOlder = release;
  answering = null;
  editor.prepend("// 1\n");
  await loadChildren(named("g"));
  const newer = children(named("g").id);
  releaseOlder();
  await older;
  expect(children(named("g").id)).toBe(newer);
  expect(named("h", named("g").id).item.selectionRange.start.line).toBe(3);
});
