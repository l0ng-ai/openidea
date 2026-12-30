import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { languages } from "@codemirror/language-data";
import { EditorView, GutterMarker, gutter, lineNumbers, type DecorationSet, type ViewPlugin } from "@codemirror/view";
import { breakpointGutter, lookOf } from "../editor/breakpointGutter";
import { executionPoint } from "../editor/execution";
import { runToCursorInlay } from "../editor/runToCursor";
import { resetLibrarySourceOrigins, useLibrarySourceOrigins } from "@/platform/libraryOrigin";
import {
  breakpointsOf,
  loadBreakpoints,
  toggleBreakpoint,
  updateBreakpoint,
  useBreakpoints,
} from "../breakpoints/store";
import {
  adoptSession,
  selectSession,
  stopTarget,
  useExecutionPoint,
  useDebug,
  handleDebugEvent,
  type DebugSession,
} from "../state";
import { clearObjectMarks, markObject, unmarkObject } from "../objectMarks";
import { gutterLineDrag } from "@/editor/core/cm/gutterDrag";
import { usePlatform } from "@/platform/platformInfo";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { getContext } from "@/platform/context";
import { completedSyntaxState } from "@/test/syntax";
import styles from "../editor/editor.module.css";

const ctx = { doc: 1, path: "/proj/a.py", language: "python", uiMode: null, readOnly: false };
const views: EditorView[] = [];
const IDS: Record<string, string> = { "C#": "csharp", Shell: "shellscript", Rust: "rust" };

function makeView(doc: string, language: Extension = [], context = ctx) {
  const view = new EditorView({
    state: completedSyntaxState(
      EditorState.create({
        doc,
        extensions: [language, lineNumbers(), breakpointGutter(context), executionPoint(context)],
      }),
    ),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const flushFrame = () => new Promise((r) => requestAnimationFrame(r));

function gutterClasses(view: EditorView): string[] {
  return [...view.dom.querySelectorAll(".cm-lineNumbers .cm-gutterElement")].map((e) => e.className);
}

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.restoreAllMocks();
});

describe("breakpoint gutter", () => {
  it("renders markers as classes on line numbers and tracks edits", async () => {
    localStorage.clear();
    loadBreakpoints("/proj");
    const view = makeView("a\nb\nc\nd\ne");
    toggleBreakpoint(ctx.path, 2);
    await flush();
    expect(gutterClasses(view).filter((c) => c.includes(styles.bp!))).toHaveLength(1);
    // The number text is still rendered.
    expect(view.dom.querySelector(`.cm-lineNumbers .${styles.bp}`)?.textContent).toBe("3");

    view.dispatch({ changes: { from: 0, insert: "new\n" } });
    expect(breakpointsOf(ctx.path).map((b) => b.line)).toEqual([3]);

    const bp = breakpointsOf(ctx.path)[0]!;
    updateBreakpoint(ctx.path, bp.id, { enabled: false });
    await flush();
    expect(view.dom.querySelector(`.${styles.disabled}`)?.textContent).toBe("4");
  });
});

describe("unbound breakpoint hint", () => {
  it("shows why the debugger couldn't bind a breakpoint on hover", async () => {
    localStorage.clear();
    loadBreakpoints("/proj");
    const view = makeView("a\nb");
    toggleBreakpoint(ctx.path, 0);
    const id = breakpointsOf(ctx.path)[0]!.id;
    useBreakpoints.setState({ status: { [id]: { verified: false, message: "No loaded code", line: 0 } } });
    useDebug.setState({ sessions: { 9: { id: 9, status: "running" } as DebugSession } });
    await flush();
    const cell = view.dom.querySelector<HTMLElement>(`.cm-lineNumbers .${styles.bp}`)!;
    const hover = () => cell.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    hover();
    expect(cell.title).toBe("No loaded code");

    useBreakpoints.setState({ status: { [id]: { verified: true, message: "No loaded code", line: 0 } } });
    hover();
    expect(cell.title).toBe("");
    useDebug.setState({ sessions: {} });
  });
});

describe("breakpoint gutter redraws", () => {
  it("follows a session starting and ending, not every update of a running one", async () => {
    localStorage.clear();
    loadBreakpoints("/proj");
    useDebug.setState({ sessions: {} });
    const view = makeView("a\nb");
    toggleBreakpoint(ctx.path, 0);
    const id = breakpointsOf(ctx.path)[0]!.id;
    useBreakpoints.setState({ status: { [id]: { verified: true, message: null, line: 0 } } });
    await flush();
    expect(view.dom.querySelector(`.${styles.verified}`)).toBeNull();

    const session = { id: 9, status: "running" } as DebugSession;
    useDebug.setState({ sessions: { 9: session } });
    await flush();
    expect(view.dom.querySelector(`.${styles.verified}`)).not.toBeNull();

    const reads = vi.spyOn(useBreakpoints, "getState");
    useDebug.setState({ sessions: { 9: { ...session, status: "paused" } } });
    useBreakpoints.setState({
      status: { [id]: useBreakpoints.getState().status[id]!, other: { verified: true, message: null, line: 3 } },
    });
    reads.mockClear();
    await flush();
    expect(reads).not.toHaveBeenCalled();

    useDebug.setState({ sessions: { 9: { ...session, status: "terminated" } } });
    await flush();
    expect(view.dom.querySelector(`.${styles.verified}`)).toBeNull();
  });
});

describe("output class gutter", () => {
  it("disables ordinary, temporary and logging breakpoints and explains why", () => {
    loadBreakpoints("/proj");
    const path = "file:///proj/target/classes/C.class";
    const view = new EditorView({
      state: EditorState.create({
        doc: "class C {}",
        extensions: [
          lineNumbers(),
          breakpointGutter({ ...ctx, path, language: "java", readOnly: true, virtual: true }),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    const cell = view.dom.querySelector(".cm-lineNumbers .cm-gutterElement")!;
    cell.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    expect(cell.closest(".cm-gutters")?.getAttribute("title")).toMatch(/output classes without source code/);
    for (const modifier of [{}, { altKey: true }, { shiftKey: true }]) {
      cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, ...modifier }));
      cell.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, ...modifier }));
    }
    expect(breakpointsOf(path)).toHaveLength(0);
  });
});

describe("breakpoint look", () => {
  it("shows the verified icon only while a session has bound it", () => {
    const b = { id: "1", line: 0, enabled: true, condition: null, logMessage: null, hitCondition: null };
    expect(lookOf(b, undefined, false, false)).toBe("normal");
    expect(lookOf(b, { verified: true } as never, false, true)).toBe("verified");
    expect(lookOf(b, { verified: false } as never, false, true)).toBe("unverified");
    expect(lookOf({ ...b, enabled: false }, { verified: true } as never, false, true)).toBe("disabled");
    expect(lookOf(b, { verified: true } as never, true, true)).toBe("muted");
    expect(lookOf({ ...b, enabled: false }, undefined, true, false)).toBe("disabled");
  });
});

describe("breakpoint click area", () => {
  class Icon extends GutterMarker {
    toDOM() {
      return document.createElement("span");
    }
  }

  it("toggles from empty space in other gutters but leaves their markers alone", () => {
    localStorage.clear();
    loadBreakpoints("/proj");
    const view = new EditorView({
      state: EditorState.create({
        doc: "a\nb",
        extensions: [
          lineNumbers(),
          gutter({
            class: "extra",
            renderEmptyElements: true,
            lineMarker: (_v, line) => (line.from > 0 ? new Icon() : null),
          }),
          breakpointGutter(ctx),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    const down = (el: Element) => {
      el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    };
    const cells = view.dom.querySelectorAll(".extra .cm-gutterElement");
    down(cells[cells.length - 1]!.firstElementChild!);
    expect(breakpointsOf(ctx.path)).toHaveLength(0);
    down(cells[0]!);
    expect(breakpointsOf(ctx.path)).toHaveLength(1);
  });
});

describe("breakpoint gutter clicks", () => {
  // Plain and modifier clicks act on release, so a drag over the gutter can select lines.
  const click = (view: EditorView, init: MouseEventInit) => {
    const cell = view.dom.querySelector(".cm-lineNumbers .cm-gutterElement:not([style*='hidden'])")!;
    cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, ...init }));
    cell.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, ...init }));
  };

  it("⇧-click adds a non-suspending logging breakpoint, ⌥-click a temporary one", () => {
    localStorage.clear();
    loadBreakpoints("/proj");
    const view = makeView("a\nb");
    click(view, { shiftKey: true });
    expect(breakpointsOf(ctx.path)[0]).toMatchObject({ line: 0, suspend: false, logHit: true });
    // Modifier clicks leave an existing breakpoint alone; a plain click removes it.
    click(view, { altKey: true });
    click(view, { shiftKey: true });
    expect(breakpointsOf(ctx.path)).toHaveLength(1);
    click(view, {});
    expect(breakpointsOf(ctx.path)).toHaveLength(0);
    click(view, { altKey: true });
    expect(breakpointsOf(ctx.path)[0]).toMatchObject({ line: 0, temporary: true });
  });

  it("adds nothing on a blank line but still removes a breakpoint there", () => {
    localStorage.clear();
    loadBreakpoints("/proj");
    const view = makeView("\na");
    for (const init of [{}, { altKey: true }, { shiftKey: true }]) click(view, init);
    expect(breakpointsOf(ctx.path)).toHaveLength(0);
    toggleBreakpoint(ctx.path, 0);
    click(view, {});
    expect(breakpointsOf(ctx.path)).toHaveLength(0);
  });

  it("middle-click enables / disables an existing breakpoint", () => {
    localStorage.clear();
    loadBreakpoints("/proj");
    const view = makeView("a\nb");
    click(view, { button: 1 });
    expect(breakpointsOf(ctx.path)).toHaveLength(0);
    toggleBreakpoint(ctx.path, 0);
    click(view, { button: 1 });
    expect(breakpointsOf(ctx.path)[0]!.enabled).toBe(false);
    click(view, { button: 1 });
    expect(breakpointsOf(ctx.path)[0]!.enabled).toBe(true);
  });
});

describe("dragging a breakpoint", () => {
  const ROW = 14; // jsdom measures nothing: CodeMirror's default line height
  const cellOf = (view: EditorView, line: number) =>
    [...view.dom.querySelectorAll(".cm-lineNumbers .cm-gutterElement:not([style*='hidden'])")][line]!;
  const mouse = (target: Element, type: string, line: number, init: MouseEventInit = {}) =>
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, button: 0, buttons: 1, clientY: line * ROW + 5, ...init }),
    );
  const drag = (view: EditorView, from: number, to: number, init: MouseEventInit = {}) => {
    mouse(cellOf(view, from), "mousedown", from);
    mouse(cellOf(view, to), "mousemove", to, init);
    const ghost = view.dom.querySelector(`.${styles.drop}`)?.textContent ?? null;
    mouse(cellOf(view, to), "mouseup", to, init);
    return ghost;
  };
  const setup = async (doc: string, ...lines: number[]) => {
    localStorage.clear();
    loadBreakpoints("/proj");
    const view = makeView(doc, gutterLineDrag);
    for (const line of lines) toggleBreakpoint(ctx.path, line);
    await flush();
    return view;
  };
  const lines = () => breakpointsOf(ctx.path).map((b) => b.line);

  it("moves it with its properties and shows where it lands", async () => {
    const view = await setup("a\nb\nc\nd", 0);
    const { id } = breakpointsOf(ctx.path)[0]!;
    updateBreakpoint(ctx.path, id, { condition: "x > 1", logExpression: "x", hitCondition: "3", suspend: false });
    expect(drag(view, 0, 2)).toBe("3");
    expect(breakpointsOf(ctx.path)).toEqual([
      expect.objectContaining({
        id,
        line: 2,
        condition: "x > 1",
        logExpression: "x",
        hitCondition: "3",
        suspend: false,
      }),
    ]);
    await flush();
    expect(view.dom.querySelector(`.${styles.drop}`)).toBeNull();
    // The press started on the breakpoint: no lines were selected.
    expect(view.state.selection.main.empty).toBe(true);
  });

  it("copies it while the copy key is held", async () => {
    const view = await setup("a\nb\nc", 0);
    updateBreakpoint(ctx.path, breakpointsOf(ctx.path)[0]!.id, { condition: "x > 1" });
    const mac = usePlatform.getState().os === "macos";
    drag(view, 0, 2, mac ? { altKey: true } : { ctrlKey: true });
    const [first, second] = breakpointsOf(ctx.path);
    expect([first, second]).toEqual([
      expect.objectContaining({ line: 0, condition: "x > 1" }),
      expect.objectContaining({ line: 2, condition: "x > 1" }),
    ]);
    expect(first!.id).not.toBe(second!.id);
  });

  it("stays where it was over a blank line, another breakpoint or outside the gutter", async () => {
    const view = await setup("a\n\nc\nd", 0, 2);
    expect(drag(view, 0, 1)).toBeNull();
    expect(drag(view, 0, 2)).toBeNull();
    mouse(cellOf(view, 0), "mousedown", 0);
    mouse(view.contentDOM, "mousemove", 3);
    mouse(view.contentDOM, "mouseup", 3);
    expect(lines()).toEqual([0, 2]);
  });

  it("stays where it was after Escape", async () => {
    const view = await setup("a\nb\nc", 0);
    mouse(cellOf(view, 0), "mousedown", 0);
    mouse(cellOf(view, 2), "mousemove", 2);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(view.dom.querySelector(`.${styles.drop}`)).toBeNull();
    mouse(cellOf(view, 2), "mouseup", 2);
    expect(lines()).toEqual([0]);
  });

  it("leaves a drag from a line without a breakpoint to the line selection", async () => {
    const view = await setup("a\nb\nc", 0);
    drag(view, 1, 2);
    expect(lines()).toEqual([0]);
    expect(view.state.selection.main.empty).toBe(false);
  });
});

describe("execution point", () => {
  it("keeps the execution line synchronized if inline rendering throws", async () => {
    useExecutionPoint.setState({ path: null, values: {} });
    const errors: unknown[] = [];
    const view = new EditorView({
      state: EditorState.create({
        doc: "x\nx\nx",
        extensions: [executionPoint(ctx), EditorView.exceptionSink.of((e) => errors.push(e))],
      }),
      parent: document.body,
    });
    views.push(view);
    const values: Record<string, string> = Object.defineProperty({}, "x", {
      enumerable: true,
      get() {
        throw new Error("inline rendering failed");
      },
    });
    useExecutionPoint.setState({ path: ctx.path, line: 0, top: true, values });
    await flush();
    expect(errors).toHaveLength(1);
    useExecutionPoint.setState({ line: 2, values: {} });
    await flush();
    expect(view.dom.querySelectorAll(".cm-line")[2]!.className).toContain(styles.execLine);
    useExecutionPoint.setState({ path: null });
    await flush();
    expect(view.dom.querySelector(`.${styles.execLine}`)).toBeNull();
  });

  it("draws the execution point's arrow in the gutter for CLion and Rider languages only (#9190)", async () => {
    const make = (language: string, path: string) => {
      const view = new EditorView({
        state: EditorState.create({
          doc: "a\nb\nc",
          extensions: [lineNumbers(), executionPoint({ ...ctx, path, language })],
        }),
        parent: document.body,
      });
      views.push(view);
      return view;
    };
    const rust = make("rust", "/proj/main.rs");
    const python = make("python", "/proj/b.py");
    useExecutionPoint.setState({ path: "/proj/main.rs", line: 1, top: true, values: {} });
    await flush();
    expect(gutterClasses(rust).map((c) => c.includes(styles.execArrow!))).toEqual([false, false, true, false]);
    useExecutionPoint.setState({ path: "/proj/b.py" });
    await flush();
    expect(gutterClasses(python).some((c) => c.includes(styles.execArrow!))).toBe(false);
    expect(python.dom.querySelector(`.${styles.execLine}`)).not.toBeNull();
    useExecutionPoint.setState({ path: null });
  });

  it("keeps refreshing the execution line around Object.prototype names", async () => {
    useExecutionPoint.setState({ path: null, values: {} });
    const view = makeView("String text = Integer.toString(40);\nint count = 40;\ncount++;\ncount++;");
    useExecutionPoint.setState({ path: ctx.path, line: 1, top: true, values: { text: "40" } });
    await flush();
    useExecutionPoint.setState({ line: 3, values: { text: "40", count: "42" } });
    await flush();
    expect(view.dom.querySelector(`.${styles.execLine}`)?.textContent).toContain("count++");
    useExecutionPoint.setState({ path: null, values: {} });
    await flush();
    expect(view.dom.querySelector(`.${styles.execLine}`)).toBeNull();
  });

  it.each([2, null])("refreshes a cached editor state when remounted at %s", async (line) => {
    useExecutionPoint.setState({ path: ctx.path, line: 0, top: true, values: {} });
    const view = makeView("first\nsecond\nthird");
    const state = view.state;
    view.destroy();
    views.splice(views.indexOf(view), 1);
    useExecutionPoint.setState({ path: line == null ? null : ctx.path, line: line ?? 0, values: {} });
    const restored = new EditorView({ state, parent: document.body });
    views.push(restored);
    await flush();
    expect(restored.dom.querySelector(`.${styles.execLine}`)?.textContent ?? null).toBe(line == null ? null : "third");
  });

  const frameCases: {
    language: string;
    source: string[];
    line: number;
    values: Record<string, string>;
    expected: [number, string][];
  }[] = [
    {
      language: "Java",
      source: [
        "class Example {",
        "  void earlier() {",
        "    int value = 11;",
        "    // value in the earlier frame",
        "    use(value);",
        "  }",
        "  void active() {",
        "    int value = 42;",
        "    /*",
        "     * value is not a reference",
        "     */",
        '    String text = "value"; /* text in a comment */ use(value);',
        "    use(value); // text only in a comment",
        "  }",
        "}",
      ],
      line: 12,
      values: { value: "42", text: '"value"' },
      expected: [
        [7, "value: 42"],
        [11, 'text: "value", value: 42'],
        [12, "value: 42"],
      ],
    },
    {
      language: "Python",
      source: [
        "def earlier():",
        "    value = 11",
        "    # value belongs to the earlier frame",
        "    return value",
        "",
        "def active():",
        "    value = 42",
        "    # value in a comment is not a reference",
        '    text = "value"',
        "    result = value + 1",
        "    print(result)",
      ],
      line: 10,
      values: { value: "42", text: '"value"', result: "43" },
      expected: [
        [6, "value: 42"],
        [8, 'text: "value"'],
        [9, "result: 43, value: 42"],
        [10, "result: 43"],
      ],
    },
    {
      language: "JavaScript",
      source: [
        "function earlier() {",
        "  let value = 11;",
        "}",
        "const value = 42;",
        "// value belongs to a comment",
        "const result = value + 1;",
        "console.log(result);",
      ],
      line: 6,
      values: { value: "42", result: "43" },
      expected: [
        [3, "value: 42"],
        [5, "result: 43, value: 42"],
        [6, "result: 43"],
      ],
    },
    {
      language: "TypeScript",
      source: [
        "function outer() {",
        "  const value = 42;",
        "  const ignored = () => {",
        "    const value = 11;",
        "    console.log(value);",
        "  };",
        "  console.log(value);",
        "}",
      ],
      line: 6,
      values: { value: "42" },
      expected: [
        [1, "value: 42"],
        [6, "value: 42"],
      ],
    },
    {
      language: "Go",
      source: [
        "package main",
        "func earlier() {",
        "  value := 11",
        "  fmt.Println(value)",
        "}",
        "func active() {",
        "  value := 42",
        "  // value in a comment",
        "  fmt.Println(value)",
        "}",
      ],
      line: 8,
      values: { value: "42" },
      expected: [
        [6, "value: 42"],
        [8, "value: 42"],
      ],
    },
    {
      language: "Rust",
      source: [
        "fn outer() {",
        "  let value = 42;",
        "  let ignored = || {",
        "    let value = 11;",
        '    println!("{}", value);',
        "  };",
        '  println!("{}", value);',
        "}",
      ],
      line: 6,
      values: { value: "42" },
      expected: [
        [1, "value: 42"],
        [6, "value: 42"],
      ],
    },
    {
      language: "Kotlin",
      source: [
        "fun earlier() {",
        "  val value = 11",
        "}",
        "fun active() {",
        "  val value = 42",
        "  println(value)",
        "}",
      ],
      line: 5,
      values: { value: "42" },
      expected: [[5, "value: 42"]],
    },
    {
      language: "C++",
      source: [
        "void earlier() {",
        "  int value = 11;",
        "  use(value);",
        "}",
        "void active() {",
        "  int value = 42;",
        "  // value in a comment",
        "  use(value);",
        "}",
      ],
      line: 7,
      values: { value: "42" },
      expected: [
        [5, "value: 42"],
        [7, "value: 42"],
      ],
    },
  ];

  it.each(frameCases)(
    "keeps inline values in the selected $language frame and out of comments",
    async ({ language, source, line, values, expected }) => {
      const parser = await languages.find((l) => l.name === language)!.load();
      const view = makeView(source.join("\n"), parser);
      useExecutionPoint.setState({ path: ctx.path, line, top: true, values });
      await flush();
      const inline = [...view.dom.querySelectorAll(".cm-line")].flatMap((e, i) => {
        const widget = e.querySelector(`.${styles.inlineValue}`);
        return widget ? [[i, widget.textContent]] : [];
      });
      expect(inline).toEqual(expected);
    },
  );

  it.each([
    ["Rust", "fn f() {", "let r: &'static str = name; let d = 'c';", "name: 1"],
    ["Rust", "fn f() {", "'outer: loop { use(name); break 'outer; }", "name: 1"],
    ["Rust", "fn f() {", "let d = 'c'; use(name); let s = \"name's\";", "name: 1"],
    ["Rust", "fn f() {", "let s: &'static str = \"c's name\";", null],
    ["Rust", "fn f() {", "let x: (&'c str, &'c str) = name;", "name: 1"],
    ["Rust", "fn f() {", "'c: loop { break 'c; }", null],
    ["Java", "class A { void f() {", "/* don't */ use(name, 'c');", "name: 1"],
    ["C++", "void f() {", "int n = 1'000 + name + 2'000;", "name: 1"],
    ["C++", "void f() {", "int n = 0xa'c'e;", null],
    ["C++", "void f() {", "auto s = 'c' + u8\"name\"; // name isn't", null],
    ["JavaScript", "function f() {", "x = /'/.test(name) || a === 'c';", "name: 1"],
    ["TSX", "function f() {", "x = <p>don't {name} won't</p>;", "name: 1"],
    ["TSX", "function f() {", "x = <p>don't name won't</p>;", null],
    ["Python", "def f():", "    größe = name  # e's", "größe: 3, name: 1"],
    ["Kotlin", "fun f() {", "/* don't */ use(name, 'c')", "name: 1"],
  ])("tells literals from other quotes in %s: %s %s", async (language, head, code, expected) => {
    const parser = await languages.find((l) => l.name === language)!.load();
    const view = makeView(`${head}\n${code}`, parser);
    const values = { name: "1", c: "2", größe: "3", e: "4", gr: "5" };
    useExecutionPoint.setState({ path: ctx.path, line: 1, top: true, values });
    await flush();
    expect(view.dom.querySelector(`.${styles.inlineValue}`)?.textContent ?? null).toBe(expected);
  });

  it.each([
    ["JavaScript", "function f() {", "log(`c ${name}: ${e.c}`, 'name');", "name: 1, e: 4"],
    ["JavaScript", "function f() {", "log(`c ${'name'} ${`e ${name}`}`);", "name: 1"],
    ["JavaScript", "function f() {", "log(`${list.map((name) => name)}`);", null],
    ["JavaScript", "function f() {", "log(`name $name {name} \\${name}`);", null],
    ["JavaScript", "function f() {", "log('${name}');", null],
    ["TSX", "function f() {", "x = <p title={`c ${name}`}>name</p>;", "name: 1"],
    ["JavaScript", "function f() { log(`c", "name ${name} e`);", "name: 1"],
    ["Python", "def f():", "    print(f'c {name} {e!r:>{größe}} {{c}}')", "name: 1, e: 4, größe: 3"],
    ["Python", "def f():", '    print(f"c {d["name"]} {e}")', "e: 4"],
    ["Python", "def f():", "    print('{name}', rf'\\d {e}')", "e: 4"],
    ["PHP", "<?php function f() {", "echo \"c $name {$e} \\$c\", '$c';", "$name: 1, $e: 4"],
    ["Kotlin", "fun f() {", "log(\"c $name ${e + 1} \\$c\", 'c')", "name: 1, e: 4"],
    ["Kotlin", "fun f() {", 'log("""c $name', "name: 1"],
    ["Groovy", "def f() {", "log(\"c $name ${e}\", '$c')", "name: 1, e: 4"],
    ["Scala", "def f() = {", 'log(s"c $name ${e}", "$c")', "name: 1, e: 4"],
    ["Dart", "f() {", "log('c $name ${e}', r'$c');", "name: 1, e: 4"],
    ["C#", "void f() {", 'log($"c {name} {{c}}", "{e}");', "name: 1"],
    ["C#", "void f() {", 'log($"{name:c} {Max(e, 1):c} {F(x: name)}");', "name: 1, e: 4"],
    ["C#", "void f() {", 'log($"{name}{e[0]:c}{F(G(1)):c}{(e ? $"{e}" : größe)}");', "name: 1, e: 4, größe: 3"],
    ["Kotlin", "fun f() {", 'log("${e::name}")', "e: 4"],
    ["Shell", "f() {", 'echo "$(( name * 2 + e )) ${x:-${x}c}"', "name: 1, e: 4"],
    ["Kotlin", "fun f() {", 'log("${e.name} ${e?.c} ${1..name}")', "e: 4, name: 1"],
    ["Groovy", "def f() {", 'log("$e.name")', "e: 4"],
    ["Shell", "f() {", 'echo "c $name ${x:-c} ${x/c/c} ${#e}"', "name: 1, e: 4"],
    ["Ruby", "def f", "  log(\"c #{name}\", '#{e}')", "name: 1"],
    ["Swift", "func f() {", 'log("c \\(name)", "e")', "name: 1"],
    ["Rust", "fn f() {", 'log("c {name}", e);', "e: 4"],
    ["Rust", "fn f() {", 'println!("c {name} {e:?} {{c}}");', "name: 1, e: 4"],
    ["Rust", "fn f() {", 'println!("{:>name$.e$} {0:c$}", x);', "name: 1, e: 4, c: 2"],
    ["Rust", "fn f() {", 'println!("{ name } {e:}<+#08.3} {{{größe:#?}}}");', "name: 1, e: 4, größe: 3"],
    ["Rust", "fn f() {", 'println!("{c} {name}", c = e);', "name: 1, c: 2, e: 4"],
    ["Rust", "fn f() {", 'println!("{c.name} {} {0} \\{c}", 1);', null],
    ["Rust", "fn f() {", 'println!("\\u{c} \\\\u{e}");', "e: 4"],
    ["Rust", "fn f() {", 'println!(r#"\\u{c} "{e}""#);', "c: 2, e: 4"],
    ["Rust", "fn f() {", 'println!("{}", "{name}");', null],
    ["Rust", "fn f() {", 'x!("{name}"); let s = "{e}"; y(&["{c}"]);', null],
    ["Rust", "fn f() {", 'std::write!(w, "{name}")?; log::info!(target: "{c}", "{e}");', "name: 1, e: 4"],
    ["Rust", "fn f() {", 'assert!(x == "{c}", "{name}"); assert_eq!("{c}", x, "{e}");', "name: 1, e: 4"],
    ["Rust", "fn f() {", 'let v = vec![format!("{name}"), g(format!["{e}"])];', "name: 1, e: 4"],
    ["Rust", "fn f() {", 'println!(/* c */ "{name}" /* c */, "{e}");', "name: 1"],
    ["Rust", "fn f() {", 'info!(k = 1; "{name}", "{c}"); info!(log, "{e}"; "k" => 1);', "name: 1, e: 4"],
    [
      "Rust",
      "fn f() {",
      'assert_eq!(m.x::<M<_, _>>(), "{c}", "{e}"); assert_eq!(1 < 2, "{c}", "{name}");',
      "e: 4, name: 1",
    ],
    ["Rust", 'fn f() { println!("c', '{name} \\\\ {e}");', "name: 1, e: 4"],
    ["Rust", "fn f() { let g = || {", 'println!("{name}"); }; }', "name: 1"],
    ["Vue", "<script>", "log(`c ${name}`)</script>", "name: 1"],
  ])("shows variables embedded in %s strings: %s %s", async (language, head, code, expected) => {
    const parser = await loadSupport(findLanguageDescription(language, "")!);
    const view = makeView(`${head}\n${code}`, parser!, { ...ctx, language: IDS[language] ?? "" });
    const values: Record<string, string> =
      language === "PHP" ? { $name: "1", $c: "2", $e: "4" } : { name: "1", c: "2", größe: "3", e: "4" };
    useExecutionPoint.setState({ path: ctx.path, line: 1, top: true, values });
    await flush();
    expect(view.dom.querySelector(`.${styles.inlineValue}`)?.textContent ?? null).toBe(expected);
  });

  it("leaves out names a Rust format call defines itself", async () => {
    const parser = await loadSupport(findLanguageDescription("Rust", "")!);
    const source = ["fn f() {", 'println!("{e} {name}",', "// note", "e = 5,", "c = 6);", "}"];
    const view = makeView(source.join("\n"), parser!, { ...ctx, language: "rust" });
    useExecutionPoint.setState({ path: ctx.path, line: 1, top: true, values: { name: "1", e: "4" } });
    await flush();
    expect(view.dom.querySelector(`.${styles.inlineValue}`)?.textContent).toBe("name: 1");
  });

  it("replaces inline values when switching selected frames in the same file", async () => {
    const parser = await languages.find((l) => l.name === "Python")!.load();
    const view = makeView(
      "def first():\n    value = 11\n    return value\ndef second():\n    value = 42\n    return value",
      parser,
    );
    const inline = () =>
      [...view.dom.querySelectorAll(".cm-line")].flatMap((e, i) => {
        const widget = e.querySelector(`.${styles.inlineValue}`);
        return widget ? [[i, widget.textContent]] : [];
      });
    useExecutionPoint.setState({ path: ctx.path, line: 2, top: true, values: { value: "11" } });
    await flush();
    expect(inline()).toEqual([
      [1, "value: 11"],
      [2, "value: 11"],
    ]);
    useExecutionPoint.setState({ line: 5, top: false, values: { value: "42" } });
    await flush();
    expect(inline()).toEqual([
      [4, "value: 42"],
      [5, "value: 42"],
    ]);
    useExecutionPoint.setState({ path: null, values: {} });
    await flush();
    expect(inline()).toEqual([]);
  });

  it("does not guess the scope of earlier lines without a structural parser", async () => {
    const view = makeView("x = 1\ny = x + 1\nprint(y)");
    useExecutionPoint.setState({ path: ctx.path, line: 1, top: true, values: { x: "1", y: "2" } });
    await flush();
    const inline = [...view.dom.querySelectorAll(`.${styles.inlineValue}`)].map((e) => e.textContent);
    expect(inline).toEqual(["y: 2, x: 1"]);
    expect(view.dom.querySelectorAll(".cm-line")[1]!.className).toContain(styles.execLine);
  });

  it("highlights the suspended line and shows inline values", async () => {
    const parser = await languages.find((l) => l.name === "Python")!.load();
    const view = makeView("x = 1\ny = x + 1\nprint(y)", parser);
    useExecutionPoint.setState({ path: ctx.path, line: 1, top: true, values: { x: "1", y: "2" } });
    await flush();
    const line = view.dom.querySelectorAll(".cm-line")[1]!;
    expect(line.className).toContain(styles.execLine);
    const inline = [...view.dom.querySelectorAll(`.${styles.inlineValue}`)].map((e) => e.textContent);
    expect(inline).toEqual(["x: 1", "y: 2, x: 1"]);
    useExecutionPoint.setState({ path: null, values: {} });
    await flush();
    expect(view.dom.querySelector(`.${styles.execLine}`)).toBeNull();
  });

  it("does not rebuild inline values on selection-only transactions", async () => {
    const parser = await languages.find((l) => l.name === "Python")!.load();
    const extension = executionPoint(ctx);
    const view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({
          doc: "x = 1\ny = x + 1\nprint(y)",
          extensions: [parser, lineNumbers(), breakpointGutter(ctx), extension],
        }),
      ),
      parent: document.body,
    });
    views.push(view);
    useExecutionPoint.setState({ path: ctx.path, line: 1, top: true, values: { x: "1", y: "2" } });
    await flush();
    const inline = (extension as readonly Extension[])[2] as ViewPlugin<{ decorations: DecorationSet }>;
    const plugin = view.plugin(inline)!;
    const decorations = plugin.decorations;
    expect(decorations.size).toBeGreaterThan(0);

    // Moving the cursor or dragging a selection must not rebuild the inline values.
    view.dispatch({ selection: { anchor: 3 } });
    expect(plugin.decorations).toBe(decorations);

    // Real document edits still rebuild them.
    view.dispatch({ changes: { from: 0, insert: "z = 0\n" } });
    expect(plugin.decorations).not.toBe(decorations);
    useExecutionPoint.setState({ path: null, values: {} });
    await flush();
  });

  it("shows and clears marked object labels on inline values reactively per session", async () => {
    const parser = await languages.find((l) => l.name === "Java")!.load();
    const view = makeView(
      "class App {\n  void run(Order order, Map map) {\n    System.out.println(order);\n    System.out.println(map);\n  }\n}",
      parser,
    );
    const inline = () =>
      [...view.dom.querySelectorAll(".cm-line")].flatMap((e, i) => {
        const widget = e.querySelector(`.${styles.inlineValue}`);
        return widget ? [[i, widget.textContent]] : [];
      });
    try {
      useDebug.setState({
        sessions: { 51: { id: 51, adapter: "java-debug", parent: null, status: "paused" } as DebugSession },
        active: 51,
      });
      useExecutionPoint.setState({
        sessionId: 51,
        path: ctx.path,
        line: 3,
        top: true,
        values: { order: "Order@1234", map: "HashMap@10 size=1" },
        variables: {
          order: {
            name: "order",
            value: "Order@1234",
            typeName: "Order",
            variablesReference: 2,
            evaluateName: "order",
          },
          map: {
            name: "map",
            value: "HashMap@10 size=1",
            typeName: "java.util.HashMap",
            variablesReference: 3,
            evaluateName: "map",
          },
        },
      });
      await flush();
      expect(inline()).toEqual([
        [1, "order: {Order@1234}, map: size = 1"],
        [2, "order: {Order@1234}"],
        [3, "map: size = 1"],
      ]);

      // Marks from another session must not bleed into session 51.
      markObject(99, "1234", "other");
      await flush();
      expect(inline()[0]![1]).toBe("order: {Order@1234}, map: size = 1");

      markObject(51, "1234", "primary");
      markObject(51, "10", "cache");
      await flush();
      expect(inline()).toEqual([
        [1, "order: {Order@1234} [primary], map: {HashMap@10} [cache] size = 1"],
        [2, "order: {Order@1234} [primary]"],
        [3, "map: {HashMap@10} [cache] size = 1"],
      ]);

      unmarkObject(51, "1234");
      await flush();
      expect(inline()[2]![1]).toBe("map: {HashMap@10} [cache] size = 1");
      expect(inline()[1]![1]).toBe("order: {Order@1234}");

      // Even if an unmarked value's plain text matches the marked display text, toggling the mark
      // updates the widget so the styled mark badge appears/disappears.
      useExecutionPoint.setState({
        sessionId: 51,
        path: ctx.path,
        line: 2,
        top: true,
        values: { order: "Order@1234 [primary]" },
        variables: {
          order: {
            name: "order",
            value: "{Order@1234} [primary]",
            typeName: null,
            variablesReference: 0,
            evaluateName: "order",
          },
        },
      });
      await flush();
      expect(view.dom.querySelector(`.${styles.inlineMark}`)).toBeNull();
      useExecutionPoint.setState({
        sessionId: 51,
        path: ctx.path,
        line: 2,
        top: true,
        values: { order: "Order@1234" },
        variables: {
          order: {
            name: "order",
            value: "Order@1234",
            typeName: "Order",
            variablesReference: 2,
            evaluateName: "order",
          },
        },
      });
      markObject(51, "1234", "primary");
      await flush();
      expect(view.dom.querySelector(`.${styles.inlineMark}`)?.textContent).toBe("[primary]");
    } finally {
      clearObjectMarks();
      useExecutionPoint.setState({ sessionId: null, path: null, values: {}, variables: {} });
      useDebug.setState({ sessions: {}, active: null });
    }
  });
});

describe("session events", () => {
  it("tracks pause / continue / termination and publishes context keys", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    adoptSession(77);
    handleDebugEvent(77, { kind: "output", category: "stdout", output: "hel" });
    handleDebugEvent(77, { kind: "output", category: "stdout", output: "lo\n" });
    await flushFrame();
    expect(useDebug.getState().console[77]!.map((l) => l.text)).toEqual(["hello\n"]);
    expect(getContext().debugSessionActive).toBe(true);
    handleDebugEvent(77, {
      kind: "stopped",
      threadId: 1,
      reason: "breakpoint",
      description: null,
      allThreadsStopped: true,
    });
    const s = useDebug.getState().sessions[77]!;
    expect(s.status).toBe("paused");
    expect(s.hits).toBe(1);
    expect(getContext().debugSessionPaused).toBe(true);
    handleDebugEvent(77, { kind: "continued", threadId: 1, allThreadsContinued: true });
    expect(useDebug.getState().sessions[77]!.status).toBe("running");
    expect(getContext().debugSessionPaused).toBe(false);
    handleDebugEvent(77, { kind: "exited", code: 0, signal: null });
    handleDebugEvent(77, { kind: "terminated" });
    expect(useDebug.getState().sessions[77]!.status).toBe("terminated");
    expect(getContext().debugSessionActive).toBe(false);
  });

  it("prints the signal that stopped a program when the adapter sent no exit code", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    adoptSession(78);
    handleDebugEvent(78, { kind: "exited", code: 143, signal: 15 });
    handleDebugEvent(78, { kind: "terminated" });
    expect(useDebug.getState().sessions[78]!.exitCode).toBe(143);
    expect(
      useDebug
        .getState()
        .console[78]!.map((l) => l.text)
        .join(""),
    ).toContain("Process finished with exit code 143 (interrupted by signal 15:SIGTERM)");
    expect(useDebug.getState().sessions[78]!.status).toBe("terminated");
  });

  it("enables Stop for the selected session tab only (#4738)", () => {
    adoptSession(80, { name: "server" });
    adoptSession(81, { name: "client" });
    selectSession(80);
    expect(getContext().debugCanStop).toBe(true);
    expect(stopTarget()?.id).toBe(80);
    handleDebugEvent(81, { kind: "terminated" });
    selectSession(81);
    // The finished session's tab: Stop is off although the server still runs.
    expect(getContext().debugSessionActive).toBe(true);
    expect(getContext().debugCanStop).toBe(false);
    expect(stopTarget()).toBeNull();
    selectSession(80);
    expect(getContext().debugCanStop).toBe(true);
    handleDebugEvent(80, { kind: "terminated" });
  });

  it("ignores sessions this window did not start, but adopts children of its own", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    adoptSession(90, { name: "app", adapter: "js-debug" });
    // Another window's session: no session, no console, no tool window.
    handleDebugEvent(91, { kind: "started", name: "other", adapter: "debugpy", parent: null });
    handleDebugEvent(91, {
      kind: "stopped",
      threadId: 1,
      reason: "breakpoint",
      description: null,
      allThreadsStopped: true,
    });
    handleDebugEvent(91, { kind: "output", category: "stdout", output: "x\n" });
    expect(useDebug.getState().sessions[91]).toBeUndefined();
    expect(useDebug.getState().console[91]).toBeUndefined();
    // A child of someone else's session is not ours either.
    handleDebugEvent(93, { kind: "started", name: "child", adapter: "debugpy", parent: 91 });
    expect(useDebug.getState().sessions[93]).toBeUndefined();
    // A child the adapter of our session started is adopted with its parent.
    handleDebugEvent(92, { kind: "started", name: "worker", adapter: "js-debug", parent: 90 });
    handleDebugEvent(92, { kind: "output", category: "stdout", output: "child\n" });
    await flushFrame();
    const child = useDebug.getState().sessions[92]!;
    expect([child.name, child.parent, child.status]).toEqual(["worker", 90, "running"]);
    expect(useDebug.getState().console[92]!.map((l) => l.text)).toEqual(["child\n"]);
    handleDebugEvent(92, { kind: "terminated" });
    handleDebugEvent(90, { kind: "terminated" });
    expect(getContext().debugSessionActive).toBe(false);
  });
});

describe("runToCursorInlay", () => {
  afterEach(() => {
    resetLibrarySourceOrigins();
    useDebug.setState({ sessions: {}, active: null });
  });

  it("statically skips .class and non-jdt virtual docs, but checks materialized stubs dynamically", () => {
    expect(runToCursorInlay({ ...ctx, path: "/proj/out/Foo.class", language: "java" })).toEqual([]);
    expect(runToCursorInlay({ ...ctx, path: "diff://a", language: "java", virtual: true })).toEqual([]);
    expect(
      runToCursorInlay({ ...ctx, path: "jdt://contents/foo.jar/Foo.class", language: "java", virtual: true }),
    ).not.toEqual([]);

    const stubPath = "/Users/u/Library/Caches/java-analyzer/sources/stubs/0123456789abcdef/org/demo/Foo.java";
    const ext = runToCursorInlay({ ...ctx, path: stubPath, language: "java", readOnly: true });
    expect(ext).not.toEqual([]);

    const view = new EditorView({
      state: EditorState.create({ doc: "class Foo {\n  void run() {}\n}\n", extensions: [lineNumbers(), ext] }),
      parent: document.body,
    });
    views.push(view);
    useDebug.setState({ sessions: { 1: { id: 1, status: "paused" } as DebugSession }, active: 1 });
    vi.spyOn(view, "posAtCoords").mockReturnValue(0);
    vi.spyOn(view, "lineBlockAtHeight").mockReturnValue({ from: 0, to: 11, top: 0, height: 20 } as ReturnType<
      EditorView["lineBlockAtHeight"]
    >);
    vi.spyOn(view, "lineBlockAt").mockReturnValue({ from: 0, to: 11, top: 0, height: 20 } as ReturnType<
      EditorView["lineBlockAt"]
    >);
    vi.spyOn(view, "coordsAtPos").mockReturnValue({ left: 40, right: 48, top: 0, bottom: 20 });

    const hover = () =>
      view.scrollDOM.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 44, clientY: 10 }));

    // Blocked while decompiled stub has no sources attached.
    hover();
    expect(view.dom.querySelector(`.${styles.runToCursor}`)).toBeNull();

    // Unlocks in place once attachSources replaces the stub.
    useLibrarySourceOrigins.setState({
      byPath: {
        [stubPath]: {
          archive: "/m2/demo-1.0-sources.jar",
          entry: "org/demo/Foo.java",
          binaryArchive: "/m2/demo-1.0.jar",
          decompiled: false,
        },
      },
      version: 1,
    });
    hover();
    expect(view.dom.querySelector(`.${styles.runToCursor}`)).not.toBeNull();

    // Hides immediately if origin later becomes decompiled again.
    useLibrarySourceOrigins.setState({
      byPath: {
        [stubPath]: { archive: "/m2/demo-1.0.jar", entry: "org/demo/Foo.class", binaryArchive: null, decompiled: true },
      },
      version: 2,
    });
    expect(view.dom.querySelector(`.${styles.runToCursor}`)).toBeNull();
  });
});
