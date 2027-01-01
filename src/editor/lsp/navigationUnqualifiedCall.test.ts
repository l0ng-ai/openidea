import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { OutlineItem } from "@/bindings";
import type { commands } from "@/platform/ipc";

// jdtls resolves nothing for a call whose arguments fit no method (one being typed, a stray
// comma); the file's own methods of that name answer an unqualified one.
const { lspGoto, docOutline, navIndexDefinitions, fsReadText } = vi.hoisted(() => ({
  lspGoto: vi.fn<typeof commands.lspGoto>(),
  docOutline: vi.fn<typeof commands.docOutline>(),
  navIndexDefinitions: vi.fn<typeof commands.navIndexDefinitions>(),
  fsReadText: vi.fn<typeof commands.fsReadText>(async () => ({
    status: "error" as const,
    error: { kind: "notFound" as const, message: "not found" },
  })),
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
      docOutline,
      navIndexDefinitions,
      fsReadText,
    },
  };
});
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { gotoTargets, outlineMethods } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { closePopup, useLspPopup } = await import("./popupStore");
const { provideEditorService } = await import("@/workbench/contributions");
const openFile = vi.fn(async () => {});
provideEditorService({ openFile } as never);

const PATH = "/p/src/Balance.java";
const range = (line: number, col: number, len = 0) => ({ start: { line, col }, end: { line, col: col + len } });
const method = (name: string, line: number): OutlineItem => ({
  name,
  detail: " : void",
  kind: "method",
  range: range(line, 2, 40),
  selection_range: range(line, 15, name.split("(")[0]!.length),
  children: [],
});
const outline = (...methods: OutlineItem[]): OutlineItem[] => [
  {
    name: "Balance",
    detail: null,
    kind: "class",
    range: range(0, 0, 1),
    selection_range: range(0, 13, 7),
    children: methods,
  },
];

let view: EditorView;
const openAt = (text: string, name: string) => {
  view?.destroy();
  view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [lspDoc.of({ doc: 1, path: PATH, language: "java", uiMode: "Java", readOnly: false })],
    }),
    parent: document.body,
  });
  view.dispatch({ selection: { anchor: text.lastIndexOf(name) + 2 } });
};

beforeEach(() => {
  vi.clearAllMocks();
  lspGoto.mockResolvedValue({ status: "ok", data: [] });
  navIndexDefinitions.mockResolvedValue({ status: "ok", data: [] });
});
afterEach(() => {
  closePopup();
  view?.destroy();
  document.body.replaceChildren();
});

describe("go to declaration on a Java call whose arguments fit no method", () => {
  it("goes to the file's only method of that name", async () => {
    docOutline.mockResolvedValue({
      status: "ok",
      data: outline(method("noAckBroadcast(AbstractBalanceServer, Set<String>)", 9)),
    });
    openAt("class Balance {\n  void run() {\n    noAckBroadcast(server, );\n  }\n}\n", "noAckBroadcast");
    await gotoTargets(view, "definition");
    expect(openFile).toHaveBeenCalledWith(PATH, { selection: { line: 9, col: 15 }, focus: true });
  });

  it("offers every overload to choose from", async () => {
    docOutline.mockResolvedValue({
      status: "ok",
      data: outline(method("send(String)", 4), method("send(String, int)", 7)),
    });
    openAt("class Balance {\n  void run() {\n    send(a, );\n  }\n}\n", "send");
    await gotoTargets(view, "definition");
    expect(openFile).not.toHaveBeenCalled();
    const popup = useLspPopup.getState().popup;
    expect(popup?.kind === "list" ? popup.items.length : 0).toBe(2);
  });

  it("leaves a qualified call to its receiver's type", async () => {
    docOutline.mockResolvedValue({ status: "ok", data: outline(method("send(String)", 4)) });
    openAt("class Balance {\n  void run() {\n    other.send(a, );\n  }\n}\n", "send");
    await gotoTargets(view, "definition");
    expect(openFile).not.toHaveBeenCalled();
    expect(docOutline).not.toHaveBeenCalled();
  });
});

describe("outlineMethods", () => {
  it("matches the name before the parameters, in nested types too", () => {
    const nested: OutlineItem = { ...outline(method("go()", 3))[0]!, name: "Inner" };
    const items = outline(method("go(int)", 1), method("gone()", 2), nested);
    expect(outlineMethods(items, "go").map((m) => m.name)).toEqual(["go(int)", "go()"]);
  });
});
