import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  _emitEditorEvent,
  CONTRIBUTED_DEFINITION,
  CONTRIBUTED_HOVER,
  type ContributedDefinition,
  type ContributedHover,
} from "@/editor/api";
import type { commands, Location } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { resetNavigationModifier } from "@/platform/navigationModifier";

type GotoResult = Awaited<ReturnType<typeof commands.lspGoto>>;
const { lspGoto, lspSourceDefinition, lspHover, lspDocumentLinks } = vi.hoisted(() => ({
  lspGoto: vi.fn<typeof commands.lspGoto>(),
  lspSourceDefinition: vi.fn<typeof commands.lspSourceDefinition>(),
  lspHover: vi.fn<typeof commands.lspHover>(async () => ({ status: "ok", data: null })),
  lspDocumentLinks: vi.fn<typeof commands.lspDocumentLinks>(async () => ({ status: "ok", data: [] })),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      lspGoto,
      lspGotoDefinition: async (
        doc: Parameters<typeof lspGoto>[0],
        pos: Parameters<typeof lspGoto>[1],
        exact: Parameters<typeof lspGoto>[3],
      ) => {
        const answer = await lspGoto(doc, pos, "definition", exact);
        if (answer.status !== "ok") return answer;
        return { status: "ok" as const, data: { targets: answer.data, origin: null } };
      },
      lspSourceDefinition,
      lspHover,
      lspDocumentLinks,
    },
  };
});

const { gotoTargets, navigationExtension } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { quickDefinition, requestHover } = await import("./hover");
const { invalidateConfigurationNavigation, installConfigurationNavigationEvents } =
  await import("./configurationNavigation");
const { gotoSourceDefinition } = await import("./typescriptCommands");
const { closePopup } = await import("./popupStore");
const { provideEditorService } = await import("@/workbench/contributions");
const openFile = vi.fn(async (_path: string, _opts: unknown) => {});
provideEditorService({ openFile } as never);

const loc = (path: string): Location => ({
  path,
  uri: null,
  range: { start: { line: 1, col: 2 }, end: { line: 1, col: 5 } },
});
const ok = (data: Location[]): GotoResult => ({ status: "ok", data });

/** A request the test answers when it wants to, in any order. */
function deferred() {
  let resolve!: (r: GotoResult) => void;
  lspGoto.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
  return (r: GotoResult) => resolve(r);
}

// `word` is where the hover probe asks (the word's start), `inside` another position in that word.
const cases = [
  { language: "java", path: "/p/Main.java", text: "service.run(); other.call();", word: 8, inside: 10, other: 21 },
  { language: "typescript", path: "/p/main.ts", text: "service.run(); other.call();", word: 8, inside: 10, other: 21 },
  {
    language: "yaml",
    path: "/p/app.yaml",
    text: "server:\n  port: 8080\n  host: x\n",
    word: 10,
    inside: 12,
    other: 23,
  },
];

let view: EditorView;
function editor(c: Pick<(typeof cases)[number], "language" | "path" | "text">) {
  view = new EditorView({
    state: EditorState.create({
      doc: c.text,
      extensions: [
        lspDoc.of({ doc: 1, path: c.path, language: c.language, uiMode: c.language, readOnly: false }),
        navigationExtension(),
      ],
    }),
    parent: document.body,
  });
  return view;
}

function hover(pos: number) {
  vi.spyOn(view, "posAtCoords").mockReturnValue(pos);
  view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, metaKey: true }));
}

function click(pos: number) {
  vi.spyOn(view, "posAtCoords").mockReturnValue(pos);
  view.contentDOM.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, metaKey: true }));
}

const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  usePlatform.setState({ os: "macos" });
  resetNavigationModifier();
  invalidateConfigurationNavigation();
  lspGoto.mockReset().mockResolvedValue(ok([loc("/p/Target.java")]));
  lspHover.mockClear();
  openFile.mockClear();
});
afterEach(() => {
  view.destroy();
  closePopup();
  document.body.replaceChildren();
  resetNavigationModifier();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("tries a later contributed definition when an earlier provider declines", async () => {
  const declined = vi.fn<ContributedDefinition>(() => false);
  const handled = vi.fn<ContributedDefinition>((_view, _pos) => {
    openFile("/p/Handled.java", {});
    return true;
  });
  view = new EditorView({
    state: EditorState.create({
      doc: "maven",
      extensions: [
        EditorState.languageData.of(() => [{ [CONTRIBUTED_DEFINITION]: declined }]),
        EditorState.languageData.of(() => [{ [CONTRIBUTED_DEFINITION]: handled }]),
      ],
    }),
    parent: document.body,
  });

  await gotoTargets(view, "definition", 0);
  expect(declined).toHaveBeenCalledOnce();
  expect(handled).toHaveBeenCalledOnce();
  expect(openFile).toHaveBeenCalledWith("/p/Handled.java", {});
  expect(lspGoto).not.toHaveBeenCalled();
});

it("tries a later contributed hover when an earlier provider declines", async () => {
  const declined = vi.fn<ContributedHover>(() => null);
  const handled = vi.fn<ContributedHover>(() => ({ from: 1, to: 3, markdown: "handled" }));
  view = new EditorView({
    state: EditorState.create({
      doc: "maven",
      extensions: [
        EditorState.languageData.of(() => [{ [CONTRIBUTED_HOVER]: declined }]),
        EditorState.languageData.of(() => [{ [CONTRIBUTED_HOVER]: handled }]),
      ],
    }),
    parent: document.body,
  });

  expect((await requestHover(view, 1))?.contents.value).toBe("handled");
  expect(declined).toHaveBeenCalledOnce();
  expect(handled).toHaveBeenCalledOnce();
});

describe("Go method navigation around a Git diff", () => {
  const working = { language: "go", path: "/p/bill.go", text: "c.buildMeasures()" };
  const revision = "git-revision:abcd/bill.go";
  const method = loc("/p/measures.go");

  it.each([
    { path: revision, result: ok([]) },
    { path: working.path, result: { status: "error", error: { kind: "unavailable", message: "starting" } } as const },
  ])("asks exactly when a click overlaps an unsuccessful hover on $path", async ({ path, result }) => {
    vi.useFakeTimers();
    editor({ ...working, path });
    const finish = deferred();
    lspGoto.mockResolvedValue(ok([method]));
    hover(2);
    await vi.advanceTimersByTimeAsync(0);
    const pending = gotoTargets(view, "definition", 5);
    await vi.advanceTimersByTimeAsync(0);
    expect(lspGoto).toHaveBeenCalledExactlyOnceWith(1, { line: 0, col: 2 }, "definition", false);
    finish(result);
    await pending;
    expect(lspGoto).toHaveBeenLastCalledWith(1, { line: 0, col: 5 }, "definition", true);
    expect(openFile).toHaveBeenCalledWith(method.path, { selection: method.range.start, focus: true });
  });

  it("does not retry a hover miss for a superseded click", async () => {
    vi.useFakeTimers();
    editor(working);
    const finish = deferred();
    hover(2);
    await vi.advanceTimersByTimeAsync(0);
    const pending = gotoTargets(view, "definition", 5);
    await vi.advanceTimersByTimeAsync(0);
    await gotoTargets(view, "definition", 0);
    finish(ok([]));
    await pending;
    expect(lspGoto).toHaveBeenCalledTimes(2);
    expect(openFile).toHaveBeenCalledOnce();
  });

  it("finishes a working-copy jump while the diff releases its revision", async () => {
    const off = installConfigurationNavigationEvents();
    try {
      editor(working);
      const finish = deferred();
      const pending = gotoTargets(view, "definition", 5);
      await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
      _emitEditorEvent({ type: "docClosed", doc: 2, path: revision });
      finish(ok([method]));
      await pending;
      expect(openFile).toHaveBeenCalledWith(method.path, { selection: method.range.start, focus: true });
    } finally {
      off();
    }
  });
});

describe.each(cases)("shared definition requests in $language", (c) => {
  it("lets a click reuse the hover probe's request for the same word", async () => {
    editor(c);
    hover(c.word);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-link")).not.toBeNull());
    click(c.inside);
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(lspGoto).toHaveBeenCalledOnce();
  });

  it("lets a click share a hover probe that is still running", async () => {
    editor(c);
    const finish = deferred();
    hover(c.word);
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
    click(c.inside);
    await settle();
    finish(ok([loc("/p/Target.java")]));
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(lspGoto).toHaveBeenCalledOnce();
  });

  it("sends one request for rapid clicks on one word and navigates once", async () => {
    editor(c);
    const finish = deferred();
    const clicks = [
      gotoTargets(view, "definition", c.inside),
      gotoTargets(view, "definition", c.word),
      gotoTargets(view, "definition", c.inside),
    ];
    await settle();
    finish(ok([loc("/p/Target.java")]));
    await Promise.all(clicks);
    expect(lspGoto).toHaveBeenCalledOnce();
    expect(openFile).toHaveBeenCalledOnce();
  });

  it("navigates for the latest click even when an earlier one answers later", async () => {
    editor(c);
    const first = deferred();
    const second = deferred();
    const earlier = gotoTargets(view, "definition", c.inside);
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
    const later = gotoTargets(view, "definition", c.other);
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledTimes(2));
    second(ok([loc("/p/Later.java")]));
    await later;
    first(ok([loc("/p/Earlier.java")]));
    await earlier;
    expect(openFile.mock.calls.map(([path]) => path)).toEqual(["/p/Later.java"]);
  });

  it("stays on the latest source definition when an earlier one answers later", async () => {
    editor(c);
    let answerFirst!: (r: GotoResult) => void;
    lspSourceDefinition
      .mockImplementationOnce(() => new Promise((r) => (answerFirst = r)))
      .mockResolvedValueOnce(ok([loc("/p/later.js")]));
    view.dispatch({ selection: { anchor: c.inside } });
    const earlier = gotoSourceDefinition(view);
    await vi.waitFor(() => expect(lspSourceDefinition).toHaveBeenCalledOnce());
    view.dispatch({ selection: { anchor: c.other } });
    await gotoSourceDefinition(view);
    answerFirst(ok([loc("/p/earlier.js")]));
    await earlier;
    expect(openFile.mock.calls.map(([path]) => path)).toEqual(["/p/later.js"]);
  });

  it("does not show an older click's hint after a newer one", async () => {
    editor(c);
    const first = deferred();
    const earlier = gotoTargets(view, "definition", c.inside);
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
    await gotoTargets(view, "definition", c.other);
    first(ok([]));
    await earlier;
    expect(document.querySelector(".cm-lsp-hint")).toBeNull();
  });

  it("does not show progress for an older request after the newer gesture finishes", async () => {
    editor(c);
    const finish = deferred();
    vi.useFakeTimers();
    const earlier = gotoTargets(view, "definition", c.inside);
    await vi.advanceTimersByTimeAsync(0);
    await gotoTargets(view, "definition", c.other);
    await vi.advanceTimersByTimeAsync(300);
    expect(document.querySelector(".cm-lsp-hint")).toBeNull();
    finish(ok([loc("/p/Stale.java")]));
    await earlier;
    expect(openFile).toHaveBeenCalledOnce();
  });

  it("asks again after an edit between hover and click", async () => {
    editor(c);
    hover(c.word);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-link")).not.toBeNull());
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
    await gotoTargets(view, "definition", c.inside);
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("does not navigate when the document changes while a request is running", async () => {
    editor(c);
    const finish = deferred();
    const pending = gotoTargets(view, "definition", c.inside);
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
    finish(ok([loc("/p/Stale.java")]));
    await pending;
    expect(openFile).not.toHaveBeenCalled();
  });

  it("does not retry an older gesture superseded during its edit backoff", async () => {
    editor(c);
    vi.useFakeTimers();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
    lspGoto.mockResolvedValueOnce(ok([]));
    const earlier = gotoTargets(view, "definition", c.inside);
    await vi.advanceTimersByTimeAsync(0);
    await gotoTargets(view, "definition", c.other);
    await vi.advanceTimersByTimeAsync(250);
    await earlier;
    expect(lspGoto).toHaveBeenCalledTimes(2);
    expect(openFile).toHaveBeenCalledOnce();
  });

  it("does not keep an empty answer", async () => {
    editor(c);
    lspGoto.mockResolvedValueOnce(ok([]));
    await gotoTargets(view, "definition", c.inside);
    await gotoTargets(view, "definition", c.inside);
    expect(lspGoto).toHaveBeenCalledTimes(2);
    expect(openFile).toHaveBeenCalledOnce();
  });

  it("does not keep a failed request", async () => {
    editor(c);
    lspGoto.mockResolvedValueOnce({ status: "error", error: { kind: "protocol", message: "boom" } });
    await gotoTargets(view, "definition", c.inside);
    await gotoTargets(view, "definition", c.inside);
    expect(lspGoto).toHaveBeenCalledTimes(2);
    expect(openFile).toHaveBeenCalledOnce();
  });

  it("re-probes a slow word through the running request", async () => {
    editor(c);
    const finish = deferred();
    vi.useFakeTimers();
    hover(c.word);
    await vi.advanceTimersByTimeAsync(3001);
    hover(c.word);
    await vi.advanceTimersByTimeAsync(0);
    expect(lspGoto).toHaveBeenCalledOnce();
    vi.useRealTimers();
    finish(ok([loc("/p/Target.java")]));
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-link")).not.toBeNull());
    expect(lspGoto).toHaveBeenCalledOnce();
  });
});

describe("shared request keys", () => {
  const java = cases[0]!;

  it("lets Quick Definition reuse the hover probe's request", async () => {
    editor(java);
    hover(java.word);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-link")).not.toBeNull());
    view.dispatch({ selection: { anchor: java.inside } });
    await quickDefinition(view);
    expect(lspGoto).toHaveBeenCalledOnce();
  });

  it("keeps navigation kinds apart", async () => {
    editor(java);
    await gotoTargets(view, "definition", java.inside);
    await gotoTargets(view, "typeDefinition", java.inside);
    await gotoTargets(view, "typeDefinition", java.word);
    expect(lspGoto.mock.calls.map(([, , kind]) => kind)).toEqual(["definition", "typeDefinition"]);
  });

  it("asks a click right after a word's last character from inside the word", async () => {
    editor(java);
    await gotoTargets(view, "definition", java.word + 3);
    expect(lspGoto).toHaveBeenCalledExactlyOnceWith(1, { line: 0, col: java.word + 2 }, "definition", true);
  });

  it("asks positions outside any word directly", async () => {
    editor(java);
    await gotoTargets(view, "definition", 14);
    await gotoTargets(view, "definition", 14);
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });
});
