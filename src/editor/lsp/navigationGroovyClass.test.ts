import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands, GotoKind, Location } from "@/platform/ipc";

// groovy-language-server knows the project's Groovy classes only, and answers the type of a
// field with the field.
const { lspGoto, findSymbols, navIndexDefinitions, fsReadText } = vi.hoisted(() => ({
  lspGoto: vi.fn<typeof commands.lspGoto>(),
  findSymbols: vi.fn<typeof commands.findSymbols>(),
  navIndexDefinitions: vi.fn<typeof commands.navIndexDefinitions>(),
  fsReadText: vi.fn<typeof commands.fsReadText>(),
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
      findSymbols,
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

const { gotoTargets } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { closePopup } = await import("./popupStore");
const { provideEditorService } = await import("@/workbench/contributions");
const openFile = vi.fn(async () => {});
provideEditorService({ openFile } as never);

const JAVA: Record<string, string> = {
  "/p/src/main/java/a/dto/User.java": "package a.dto;\n\npublic class User {}\n",
  "/p/src/main/java/b/User.java": "package b;\n\npublic class User {}\n",
};
const FIELD: Location = { path: "/p/A.groovy", range: { start: { line: 3, col: 4 }, end: { line: 3, col: 13 } } };
const GROOVY_CLASS: Location = {
  path: "/p/a/User.groovy",
  range: { start: { line: 2, col: 0 }, end: { line: 4, col: 1 } },
};
let answers: Partial<Record<GotoKind, Location[]>>;

let view: EditorView;
/** Puts the caret on the `occurrence`-th `name` of `text` and goes to its declaration. */
async function goto(text: string, name: string, occurrence = 0) {
  view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [lspDoc.of({ doc: 1, path: "/p/A.groovy", language: "groovy", uiMode: "Groovy", readOnly: false })],
    }),
    parent: document.body,
  });
  let from = -1;
  for (let i = 0; i <= occurrence; i++) from = text.indexOf(name, from + 1);
  view.dispatch({ selection: { anchor: from + 1 } });
  await gotoTargets(view, "definition");
}

beforeEach(() => {
  vi.clearAllMocks();
  answers = {};
  lspGoto.mockImplementation(async (_doc, _pos, kind) => ({ status: "ok", data: answers[kind] ?? [] }));
  navIndexDefinitions.mockResolvedValue({ status: "ok", data: [] });
  findSymbols.mockImplementation((async (name: string) => ({
    status: "ok",
    data:
      name === "User"
        ? Object.keys(JAVA).map((path) => ({
            path,
            name: "User",
            kind: "class",
            container: null,
            range: { start: { line: 2, col: 13 }, end: { line: 2, col: 17 } },
          }))
        : [],
  })) as never);
  fsReadText.mockImplementation(async (path) => ({ status: "ok", data: JAVA[path] ?? "" }));
});
afterEach(() => {
  closePopup();
  view.destroy();
  document.body.replaceChildren();
});

const DTO = ["/p/src/main/java/a/dto/User.java", { selection: { line: 2, col: 13 }, focus: true }];

describe("go to declaration on a class in Groovy", () => {
  it.each([
    ["the import", "package x\nimport a.dto.User\n", 0],
    ["a use the server can't resolve", "package x\nimport a.dto.User\n\ndef u = new User()\n", 1],
    ["a use through an on-demand import", "package x\nimport a.dto.*\n\ndef u = new User()\n", 0],
    ["a use in the class's own package", "package a.dto\n\ndef u = new User()\n", 0],
  ])("opens the Java class from %s", async (_name, text, occurrence) => {
    await goto(text, "User", occurrence);
    expect(openFile).toHaveBeenCalledWith(...DTO);
  });

  it("doesn't guess when the imports don't name the class", async () => {
    await goto("package x\n\ndef u = new User()\n", "User");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens the class from the type of a field, not the field's usages", async () => {
    answers = { definition: [FIELD] };
    await goto("package x\nimport a.dto.User\nclass A {\n    User user\n}\n", "User", 1);
    expect(openFile).toHaveBeenCalledWith(...DTO);
  });

  it("asks the server for the type of a field whose class is a Groovy one", async () => {
    answers = { definition: [FIELD], typeDefinition: [GROOVY_CLASS] };
    await goto("package x\n\nclass A {\n    User user\n}\n", "User");
    expect(openFile).toHaveBeenCalledWith("/p/a/User.groovy", expect.anything());
  });

  it("stays on a declaration's own name", async () => {
    answers = { definition: [FIELD], typeDefinition: [GROOVY_CLASS] };
    await goto("package x\n\nclass A {\n    User user\n}\n", "user");
    expect(openFile).not.toHaveBeenCalled();
  });
});
