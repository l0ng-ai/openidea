import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands, Location, StringKeyTarget } from "@/platform/ipc";

// `['key1']`: no type connects the string to `{ key1: 1 }`, so the TypeScript server answers nothing.
const { lspGoto, navStringKeys, navIndexDefinitions, cancelRequest, readManyFileLines } = vi.hoisted(() => ({
  lspGoto: vi.fn<typeof commands.lspGoto>(),
  navStringKeys: vi.fn<typeof commands.navStringKeys>(),
  navIndexDefinitions: vi.fn<typeof commands.navIndexDefinitions>(),
  cancelRequest: vi.fn<typeof commands.cancelRequest>(),
  readManyFileLines: vi.fn(async () => new Map<string, string[] | null>()),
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
      navStringKeys,
      navIndexDefinitions,
      cancelRequest,
    },
  };
});
vi.mock("./files", async (orig) => ({ ...(await orig<typeof import("./files")>()), readManyFileLines }));

const { gotoTargets } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { closePopup, useLspPopup } = await import("./popupStore");
const { provideEditorService } = await import("@/workbench/contributions");
const openFile = vi.fn(async () => {});
provideEditorService({ openFile } as never);

const at = (path: string, line: number): Location => ({
  path,
  range: { start: { line, col: 2 }, end: { line, col: 6 } },
  uri: null,
});
const key = (path: string, line: number, container: string): StringKeyTarget => ({
  kind: "property",
  container,
  location: at(path, line),
});
const found = (targets: StringKeyTarget[], limitHit = false) =>
  navStringKeys.mockResolvedValue({ status: "ok", data: { name: "key1", targets, limitHit } });

let view: EditorView;
function open(language: string, text = "const ar = ['key1'];\n") {
  view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [lspDoc.of({ doc: 1, path: "/p/use.ts", language, uiMode: language, readOnly: false })],
    }),
    parent: document.body,
  });
  view.dispatch({ selection: { anchor: text.indexOf("key1") + 2 } });
}
const popup = () => {
  const shown = useLspPopup.getState().popup;
  return shown?.kind === "list" ? shown : null;
};

beforeEach(() => {
  vi.clearAllMocks();
  lspGoto.mockResolvedValue({ status: "ok", data: [] });
  navIndexDefinitions.mockResolvedValue({ status: "ok", data: [] });
  cancelRequest.mockResolvedValue(undefined);
  navStringKeys.mockResolvedValue({ status: "ok", data: null });
});
afterEach(() => {
  closePopup();
  view.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("go to declaration on a string that names a property", () => {
  it.each(["javascript", "javascriptreact", "typescript", "typescriptreact", "vue", "svelte"])(
    "goes to the only property of that name (%s)",
    async (language) => {
      found([key("/p/ob.ts", 3, "ob")]);
      open(language);
      await gotoTargets(view, "definition");
      expect(navStringKeys).toHaveBeenCalledWith(1, { line: 0, col: 15 }, expect.any(Number));
      expect(openFile).toHaveBeenCalledWith("/p/ob.ts", { selection: { line: 3, col: 2 }, focus: true });
      expect(popup()).toBeNull();
    },
  );

  it("lists several, by what declares them", async () => {
    found([key("/p/ob.ts", 3, "ob"), key("/p/other.ts", 5, "Props")]);
    open("typescript");
    await gotoTargets(view, "definition");
    expect(popup()?.title).toBe("Choose Declaration of key1 (2 found, based on syntax)");
    expect(popup()?.items.map((i) => i.label)).toEqual(["ob", "Props"]);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("says that there are more than the list shows", async () => {
    found([key("/p/ob.ts", 3, "ob"), key("/p/other.ts", 5, "Props")], true);
    open("typescript");
    await gotoTargets(view, "definition");
    expect(popup()?.title).toBe("Choose Declaration of key1 (2+ found, based on syntax)");
  });

  it("doesn't pick the only one found when the search was cut short", async () => {
    found([key("/p/ob.ts", 3, "ob")], true);
    open("typescript");
    await gotoTargets(view, "definition");
    expect(openFile).not.toHaveBeenCalled();
    expect(popup()?.items).toHaveLength(1);
  });

  it("leaves the language server's answer alone", async () => {
    lspGoto.mockResolvedValue({ status: "ok", data: [at("/p/typed.ts", 1)] });
    found([key("/p/ob.ts", 3, "ob")]);
    open("typescript");
    await gotoTargets(view, "definition");
    expect(navStringKeys).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledWith("/p/typed.ts", expect.anything());
  });

  it.each(["implementation", "typeDefinition"] as const)("isn't used for %s", async (kind) => {
    found([key("/p/ob.ts", 3, "ob")]);
    open("typescript");
    await gotoTargets(view, kind);
    expect(navStringKeys).not.toHaveBeenCalled();
  });

  it("isn't used in other languages", async () => {
    found([key("/p/ob.ts", 3, "ob")]);
    open("python");
    await gotoTargets(view, "definition");
    expect(navStringKeys).not.toHaveBeenCalled();
  });

  it("prefers a declaration in an attached dependency project", async () => {
    const symbol = { name: "key1", kind: "class", container: null, relPath: "dep.ts", definition: true, score: 0 };
    navIndexDefinitions.mockResolvedValue({
      status: "ok",
      data: [{ ...symbol, path: "/dep/dep.ts", range: at("", 7).range, indices: [] } as never],
    });
    found([key("/p/ob.ts", 3, "ob")]);
    open("typescript");
    await gotoTargets(view, "definition");
    expect(openFile).toHaveBeenCalledWith("/dep/dep.ts", expect.anything());
    expect(navStringKeys).not.toHaveBeenCalled();
  });

  it("finds nothing when no property has that name or the host lacks the command", async () => {
    found([]);
    open("typescript");
    await gotoTargets(view, "definition");
    navStringKeys.mockRejectedValue(new Error("unknown command"));
    await gotoTargets(view, "definition");
    expect(navStringKeys).toHaveBeenCalledTimes(2);
    expect(openFile).not.toHaveBeenCalled();
    expect(popup()).toBeNull();
  });

  it("stops the search and stays put once the text changed", async () => {
    vi.useFakeTimers();
    let answer = (_: Awaited<ReturnType<typeof commands.navStringKeys>>) => {};
    navStringKeys.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    open("typescript");
    const gone = gotoTargets(view, "definition");
    await vi.waitFor(() => expect(navStringKeys).toHaveBeenCalled());
    view.dispatch({ changes: { from: 0, insert: " " } });
    await vi.advanceTimersByTimeAsync(100);
    expect(cancelRequest).toHaveBeenCalledWith(navStringKeys.mock.calls[0]![2]);
    answer({ status: "ok", data: { name: "key1", targets: [key("/p/ob.ts", 3, "ob")], limitHit: false } });
    await gone;
    expect(openFile).not.toHaveBeenCalled();
  });
});
