import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { syntaxHighlighting, defaultHighlightStyle, highlightingFor } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { setSyntaxHighlights, syntaxHighlightField } from "@/editor/core/cm/syntaxHighlight";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import { invalidateNavigationProviders, viewShown } from "@/editor/api";
const ipc = vi.hoisted(() => ({
  pluginLanguageVisuals: vi.fn(),
  lspExecuteCommand: vi.fn(async () => ({ status: "ok", data: null })),
  pluginGutterActions: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: ipc,
}));
const { injectedHighlights, pluginLanguageVisuals } = await import("./languageVisuals");
const { projectMarkerIcon } = await import("./markerIcons");
const ctx = { doc: 7, path: "/p/a.txt", language: "text", uiMode: null, readOnly: false };
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
  ipc.pluginLanguageVisuals.mockReset();
  ipc.pluginGutterActions.mockReset();
  vi.clearAllMocks();
});
it("highlights only the embedded slice with its own parser and the editor theme", async () => {
  const state = EditorState.create({
    doc: "host SELECT a FROM t host",
    extensions: [syntaxHighlighting(defaultHighlightStyle)],
  });
  const deco = await injectedHighlights(state, [
    { range: { start: { line: 0, col: 5 }, end: { line: 0, col: 20 } }, language: "sql" },
  ]);
  expect(deco.size).toBeGreaterThan(0);
  const cursor = deco.iter();
  while (cursor.value) {
    expect(cursor.from).toBeGreaterThanOrEqual(5);
    expect(cursor.to).toBeLessThanOrEqual(20);
    expect(cursor.value.spec.class).toMatch(/\S/);
    cursor.next();
  }
});
it("shows the embedded language in place of the host's string colour", async () => {
  vi.useFakeTimers();
  const doc = 'q = "SELECT a FROM t";';
  ipc.pluginLanguageVisuals.mockResolvedValue({
    status: "ok",
    data: {
      version: 2,
      injections: [{ range: { start: { line: 0, col: 5 }, end: { line: 0, col: 20 } }, language: "sql" }],
      colors: [],
      gutterActions: [],
    },
  });
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        iconAreaExtension,
        syntaxHighlighting(defaultHighlightStyle),
        syntaxHighlightField,
        pluginLanguageVisuals(ctx),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  view.dispatch({ effects: setSyntaxHighlights.of({ kinds: ["string"], data: [4, 21, 0] }) });
  await vi.advanceTimersByTimeAsync(300);
  await vi.waitFor(() => expect(view.dom.querySelector(".cm-injected-text")).not.toBeNull());
  /** The class of the innermost element around `text`, which decides its colour. */
  const inner = (text: string) => {
    const walker = document.createTreeWalker(view.contentDOM, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) if (walker.currentNode.textContent!.includes(text)) break;
    return walker.currentNode.parentElement!.className;
  };
  const string = inner('"');
  expect(string).toBe(highlightingFor(view.state, [tags.string]));
  expect(inner("SELECT")).toBe(highlightingFor(view.state, [tags.keyword]));
  expect(inner(" a ")).toBe("cm-injected-text");
});
it("renders owned gutter commands and drops answers to superseded buffers", async () => {
  vi.useFakeTimers();
  let answer!: (v: unknown) => void;
  ipc.pluginLanguageVisuals.mockImplementationOnce(
    () =>
      new Promise((r) => {
        answer = r;
      }),
  );
  const visual = {
    version: 2,
    injections: [],
    colors: [],
    gutterActions: [["test", { line: 0, icon: "run", tooltip: "Run test", command: "run", argument: "value" }]],
  };
  ipc.pluginLanguageVisuals.mockResolvedValue({ status: "ok", data: visual });
  const view = new EditorView({
    state: EditorState.create({ doc: "before", extensions: [iconAreaExtension, pluginLanguageVisuals(ctx)] }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(300);
  view.dispatch({ changes: { from: 0, to: 6, insert: "after" } });
  answer({ status: "ok", data: visual });
  await vi.advanceTimersByTimeAsync(0);
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBeNull();
  await vi.advanceTimersByTimeAsync(300);
  const button = view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!;
  expect(button.getAttribute("aria-label")).toBe("Run test");
  button.click();
  expect(ipc.lspExecuteCommand).toHaveBeenCalledWith(
    7,
    expect.objectContaining({ command: "openidea.plugin-language:test:run", arguments: ['"value"'] }),
  );
});

it("keeps Run buttons mounted while edits and delayed refreshes move their lines", async () => {
  vi.useFakeTimers();
  const action = { line: 0, icon: "run", tooltip: "Run sum", command: "run", argument: "sum" };
  const visual = { version: 1, injections: [], colors: [], gutterActions: [["riscv", action]] };
  ipc.pluginLanguageVisuals.mockResolvedValueOnce({ status: "ok", data: visual });
  const view = new EditorView({
    state: EditorState.create({ doc: "sum: ret", extensions: [iconAreaExtension, pluginLanguageVisuals(ctx)] }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(300);
  const button = view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!;
  expect(button).not.toBeNull();
  const area = view.dom.querySelector(".cm-openidea-iconArea");
  let answer!: (value: unknown) => void;
  ipc.pluginLanguageVisuals.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  view.dispatch({ changes: { from: 8, insert: " " } });
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);
  await vi.advanceTimersByTimeAsync(300);
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);
  answer({ status: "ok", data: visual });
  await vi.advanceTimersByTimeAsync(0);
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);
  expect(view.dom.querySelector(".cm-openidea-iconArea")).toBe(area);

  ipc.pluginLanguageVisuals.mockResolvedValueOnce({ status: "ok", data: visual });
  invalidateNavigationProviders();
  await vi.advanceTimersByTimeAsync(0);
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);
  await vi.advanceTimersByTimeAsync(300);
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);

  ipc.pluginLanguageVisuals.mockResolvedValueOnce({
    status: "ok",
    data: { ...visual, gutterActions: [["riscv", { ...action, line: 1 }]] },
  });
  view.dispatch({ changes: { from: 0, insert: "\n" } });
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);
  await vi.advanceTimersByTimeAsync(300);
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);
  button.click();
  expect(ipc.lspExecuteCommand).toHaveBeenLastCalledWith(
    7,
    expect.objectContaining({ command: "openidea.plugin-language:riscv:run", arguments: ['"sum"'] }),
  );
});

it("retains buttons on refresh failures and removes them when the provider confirms removal", async () => {
  vi.useFakeTimers();
  const visual = {
    version: 1,
    injections: [],
    colors: [],
    gutterActions: [["test", { line: 0, icon: "run", tooltip: "Run test", command: "run", argument: null }]],
  };
  ipc.pluginLanguageVisuals.mockResolvedValueOnce({ status: "ok", data: visual });
  const view = new EditorView({
    state: EditorState.create({ doc: "main: ret", extensions: [iconAreaExtension, pluginLanguageVisuals(ctx)] }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(300);
  const button = view.dom.querySelector(".cm-plugin-gutter-action");
  expect(button).not.toBeNull();
  ipc.pluginLanguageVisuals.mockRejectedValueOnce(new Error("refresh interrupted"));
  view.dispatch({ changes: { from: 9, insert: " " } });
  await vi.advanceTimersByTimeAsync(300);
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);

  ipc.pluginLanguageVisuals.mockResolvedValueOnce({ status: "ok", data: { ...visual, gutterActions: [] } });
  view.dispatch({ changes: { from: 0, to: view.state.doc.length } });
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBe(button);
  await vi.advanceTimersByTimeAsync(300);
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).toBeNull();
});

it("leaves actions inert from an edit until the plugin answers for the new text", async () => {
  vi.useFakeTimers();
  const action = { line: 0, icon: "run", tooltip: "Run build", command: "run", argument: "build" };
  const visual = { version: 1, injections: [], colors: [], gutterActions: [["task", action]] };
  ipc.pluginLanguageVisuals.mockResolvedValueOnce({ status: "ok", data: visual });
  const view = new EditorView({
    state: EditorState.create({ doc: "build:", extensions: [iconAreaExtension, pluginLanguageVisuals(ctx)] }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(300);
  const button = view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!;
  expect(view.dom.classList.contains("cm-plugin-actions-stale")).toBe(false);

  let answer!: (value: unknown) => void;
  ipc.pluginLanguageVisuals.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  view.dispatch({ changes: { from: 0, to: 5, insert: "test" } });
  expect(view.dom.classList.contains("cm-plugin-actions-stale")).toBe(true);
  button.click();
  await vi.advanceTimersByTimeAsync(300);
  button.click();
  expect(ipc.lspExecuteCommand).not.toHaveBeenCalled();

  answer({ status: "ok", data: { ...visual, gutterActions: [["task", { ...action, argument: "test" }]] } });
  await vi.advanceTimersByTimeAsync(0);
  expect(view.dom.classList.contains("cm-plugin-actions-stale")).toBe(false);
  view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!.click();
  expect(ipc.lspExecuteCommand).toHaveBeenCalledWith(7, expect.objectContaining({ arguments: ['"test"'] }));
});

it("shows gutter commands while navigation providers keep changing (#8056)", async () => {
  vi.useFakeTimers();
  const visual = {
    version: 1,
    injections: [],
    colors: [],
    gutterActions: [["test", { line: 0, icon: "run", tooltip: "Run test", command: "run", argument: null }]],
  };
  // Each answer takes longer than the gap between two notifications.
  ipc.pluginLanguageVisuals.mockImplementation(
    () => new Promise((resolve) => setTimeout(() => resolve({ status: "ok", data: visual }), 400)),
  );
  const view = new EditorView({
    state: EditorState.create({ doc: "test one", extensions: [iconAreaExtension, pluginLanguageVisuals(ctx)] }),
    parent: document.body,
  });
  views.push(view);
  // Indexing a large project notifies about every 250 ms for a long time.
  for (let i = 0; i < 20 && !view.dom.querySelector(".cm-plugin-gutter-action"); i++) {
    invalidateNavigationProviders();
    await vi.advanceTimersByTimeAsync(250);
  }
  expect(ipc.pluginLanguageVisuals).toHaveBeenCalled();
  expect(view.dom.querySelector(".cm-plugin-gutter-action")).not.toBeNull();
});

const late = (gutterActions: unknown[], lateGutterActions: string[]) => ({
  status: "ok",
  data: { version: 1, injections: [], colors: [], gutterActions, lateGutterActions },
});
const runAction = (argument: string) => ({ line: 0, icon: "run", tooltip: argument, command: "run", argument });
function editor(doc: string) {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [iconAreaExtension, pluginLanguageVisuals(ctx)] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const buttons = (view: EditorView) =>
  [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-plugin-gutter-action")].map((b) => b.title);

it("asks again for gutter actions a plugin was too late to answer in a new editor (#8379)", async () => {
  vi.useFakeTimers();
  // The first call ran past the edit-path budget: no answer from that plugin, not "no actions".
  ipc.pluginLanguageVisuals.mockResolvedValue(late([], ["mybatis"]));
  ipc.pluginGutterActions.mockResolvedValue({
    status: "ok",
    data: { actions: [["mybatis", runAction("mapper")]], late: [] },
  });
  const view = editor("interface UserMapper");
  // No edit, no provider change: nothing else would ask again.
  await vi.advanceTimersByTimeAsync(5000);
  expect(buttons(view)).toEqual(["mapper"]);
  // Only the gutter actions are asked again; injections, colors and hover actions stay.
  expect(ipc.pluginLanguageVisuals).toHaveBeenCalledTimes(1);
  expect(ipc.pluginGutterActions).toHaveBeenCalledTimes(1);
});

it("shows the plugins that answered at once and stops asking one that is always too late", async () => {
  vi.useFakeTimers();
  ipc.pluginLanguageVisuals.mockResolvedValue(late([["fast", runAction("fast")]], ["slow"]));
  ipc.pluginGutterActions.mockResolvedValue({
    status: "ok",
    data: { actions: [["fast", runAction("fast")]], late: ["slow"] },
  });
  const view = editor("run");
  await vi.advanceTimersByTimeAsync(300);
  expect(buttons(view)).toEqual(["fast"]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ipc.pluginGutterActions).toHaveBeenCalledTimes(3);
  expect(buttons(view)).toEqual(["fast"]);
});

it("applies what on-time plugins answered and asks only the late one again", async () => {
  vi.useFakeTimers();
  ipc.pluginLanguageVisuals.mockResolvedValueOnce(
    late(
      [
        ["a", runAction("a")],
        ["b", runAction("b")],
      ],
      [],
    ),
  );
  const view = editor("run");
  await vi.advanceTimersByTimeAsync(300);
  expect(buttons(view).sort()).toEqual(["a", "b"]);
  // `a` revokes its action; `b` is too late.
  ipc.pluginLanguageVisuals.mockResolvedValueOnce(late([], ["b"]));
  // The ask again names `a` too: only the late plugin's part is taken.
  ipc.pluginGutterActions.mockResolvedValue({
    status: "ok",
    data: {
      actions: [
        ["a", runAction("a2")],
        ["b", runAction("b")],
      ],
      late: [],
    },
  });
  invalidateNavigationProviders();
  await vi.advanceTimersByTimeAsync(300);
  expect(buttons(view)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(buttons(view)).toEqual(["b"]);
  view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!.click();
  expect(ipc.lspExecuteCommand).toHaveBeenCalledWith(7, expect.objectContaining({ arguments: ['"b"'] }));
});

it("drops an ask again once a full refresh has started after it", async () => {
  vi.useFakeTimers();
  ipc.pluginLanguageVisuals.mockResolvedValueOnce(late([], ["b"]));
  let full!: (v: unknown) => void;
  let again!: (v: unknown) => void;
  ipc.pluginGutterActions.mockImplementationOnce(() => new Promise((r) => (again = r)));
  const view = editor("run");
  await vi.advanceTimersByTimeAsync(1300);
  expect(again).toBeDefined();
  // A full refresh starts while the ask again is in flight; the ask again answers first.
  ipc.pluginLanguageVisuals.mockImplementationOnce(() => new Promise((r) => (full = r)));
  invalidateNavigationProviders();
  await vi.advanceTimersByTimeAsync(300);
  expect(full).toBeDefined();
  again({ status: "ok", data: { actions: [["b", runAction("stale")]], late: [] } });
  await vi.advanceTimersByTimeAsync(0);
  expect(buttons(view)).toEqual([]);
  full(late([["b", runAction("new")]], []));
  await vi.advanceTimersByTimeAsync(0);
  expect(buttons(view)).toEqual(["new"]);
});

it("drops a late plugin's actions placed for older text, then shows its answer for the new text", async () => {
  vi.useFakeTimers();
  ipc.pluginLanguageVisuals.mockResolvedValueOnce(late([["task", runAction("build")]], []));
  const view = editor("build:");
  await vi.advanceTimersByTimeAsync(300);
  expect(buttons(view)).toEqual(["build"]);
  ipc.pluginLanguageVisuals.mockResolvedValueOnce(late([], ["task"]));
  ipc.pluginGutterActions.mockResolvedValue({
    status: "ok",
    data: { actions: [["task", runAction("test")]], late: [] },
  });
  view.dispatch({ changes: { from: 0, to: 5, insert: "test" } });
  await vi.advanceTimersByTimeAsync(300);
  expect(buttons(view)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(buttons(view)).toEqual(["test"]);
  view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!.click();
  expect(ipc.lspExecuteCommand).toHaveBeenCalledWith(7, expect.objectContaining({ arguments: ['"test"'] }));
});

it("only adds through an ask again: a plugin's actions that answered in time stay, without duplicates", async () => {
  vi.useFakeTimers();
  // `x` answered for the embedded SQL (line 1) but was too late for the host text.
  ipc.pluginLanguageVisuals.mockResolvedValueOnce(late([["x", { ...runAction("sql"), line: 1 }]], ["x"]));
  // Asked again, the embedded detection was itself late: only the host action comes back.
  ipc.pluginGutterActions
    .mockResolvedValueOnce({ status: "ok", data: { actions: [["x", runAction("host")]], late: ["x"] } })
    .mockResolvedValueOnce({
      status: "ok",
      data: {
        actions: [
          ["x", runAction("host")],
          ["x", { ...runAction("sql"), line: 1 }],
        ],
        late: [],
      },
    });
  const view = editor("host\nselect 1");
  await vi.advanceTimersByTimeAsync(300);
  expect(buttons(view)).toEqual(["sql"]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(buttons(view)).toEqual(["host", "sql"]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(buttons(view)).toEqual(["host", "sql"]);
  expect(ipc.pluginGutterActions).toHaveBeenCalledTimes(2);
});

it("keeps what an ask again added when a later full refresh still finds the plugin late", async () => {
  vi.useFakeTimers();
  // The plugin stays late for every full refresh of this text (or the request cache answers again).
  ipc.pluginLanguageVisuals.mockResolvedValue(late([], ["b"]));
  ipc.pluginGutterActions.mockResolvedValue({ status: "ok", data: { actions: [["b", runAction("b")]], late: [] } });
  const view = editor("run");
  await vi.advanceTimersByTimeAsync(1300);
  expect(buttons(view)).toEqual(["b"]);
  // A marker icon declared meanwhile refreshes with the same providers: the request cache
  // answers with the first, late answer.
  projectMarkerIcon("b", { id: "i", icon: "i.svg" });
  await vi.advanceTimersByTimeAsync(300);
  expect(ipc.pluginLanguageVisuals).toHaveBeenCalledTimes(1);
  expect(buttons(view)).toEqual(["b"]);
  // Already answered for this text: not asked again.
  await vi.advanceTimersByTimeAsync(5000);
  expect(ipc.pluginGutterActions).toHaveBeenCalledTimes(1);
});

it("refreshes gutter actions after a button's command runs", async () => {
  vi.useFakeTimers();
  let reviewed = false;
  const action = (icon: string, tooltip: string) => ({
    line: 0,
    icon,
    tooltip,
    command: "toggle",
    argument: null,
  });
  ipc.pluginLanguageVisuals.mockImplementation(async () => ({
    status: "ok",
    data: {
      version: 1,
      injections: [],
      colors: [],
      gutterActions: [["review", reviewed ? action("implemented", "Reviewed") : action("run", "Mark reviewed")]],
    },
  }));
  const view = editor("fn review() {}");
  await vi.advanceTimersByTimeAsync(300);
  const button = view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!;
  const before = button.innerHTML;
  expect(button.getAttribute("aria-label")).toBe("Mark reviewed");
  ipc.lspExecuteCommand.mockImplementationOnce(async () => {
    reviewed = true;
    return { status: "ok", data: null };
  });
  button.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(ipc.pluginLanguageVisuals).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(300);
  const updated = view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!;
  expect(updated.getAttribute("aria-label")).toBe("Reviewed");
  expect(updated.innerHTML).not.toBe(before);
});

it("drops stale late-answer cache when refreshing after a button action", async () => {
  vi.useFakeTimers();
  let reviewed = false;
  const action = (icon: string, tooltip: string) => ({
    line: 0,
    icon,
    tooltip,
    command: "toggle",
    argument: null,
  });
  ipc.pluginLanguageVisuals.mockResolvedValue(late([], ["review"]));
  ipc.pluginGutterActions.mockImplementation(async () => ({
    status: "ok",
    data: {
      actions: [["review", reviewed ? action("implemented", "Reviewed") : action("run", "Mark reviewed")]],
      late: [],
    },
  }));
  const view = editor("fn review() {}");
  await vi.advanceTimersByTimeAsync(1300);
  const button = view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!;
  expect(button.getAttribute("aria-label")).toBe("Mark reviewed");
  ipc.lspExecuteCommand.mockImplementationOnce(async () => {
    reviewed = true;
    return { status: "ok", data: null };
  });
  button.click();
  await vi.advanceTimersByTimeAsync(1300);
  const updated = view.dom.querySelector<HTMLButtonElement>(".cm-plugin-gutter-action")!;
  expect(updated.getAttribute("aria-label")).toBe("Reviewed");
});

it("asks again once a tab hidden before the ask again is shown", async () => {
  vi.useFakeTimers();
  ipc.pluginLanguageVisuals.mockResolvedValue(late([], ["b"]));
  ipc.pluginGutterActions.mockResolvedValue({ status: "ok", data: { actions: [["b", runAction("b")]], late: [] } });
  const view = editor("run");
  await vi.advanceTimersByTimeAsync(300);
  const parent = view.dom.parentElement!;
  view.dom.remove();
  await vi.advanceTimersByTimeAsync(5000);
  expect(ipc.pluginGutterActions).not.toHaveBeenCalled();
  parent.appendChild(view.dom);
  view.dispatch({ effects: viewShown.of(null) });
  await vi.advanceTimersByTimeAsync(1300);
  expect(buttons(view)).toEqual(["b"]);
});
