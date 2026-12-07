import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import type { CodeAction } from "@/bindings";

const edit = { files: [{ kind: "create" as const, path: "/p/.editorconfig", overwrite: false }] };
const lspResolveCodeAction = vi.fn(async (_doc: number, action: CodeAction) => ({
  status: "ok" as const,
  data: { ...action, edit },
}));
const lspExecuteCodeAction = vi.fn(async (_request: number, _doc: number, _action: CodeAction) => ({
  status: "ok" as const,
  data: [] as string[],
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, lspResolveCodeAction, lspExecuteCodeAction },
  };
});
type Item = { label: string; section: { label: string }; run: () => Promise<void> };
const popups: { title: string; items: Item[] }[] = [];
vi.mock("./popupStore", async (orig) => ({
  ...(await orig<typeof import("./popupStore")>()),
  caretAnchor: () => ({ x: 0, y: 0 }),
  openPopup: (p: (typeof popups)[number]) => popups.push(p),
}));
vi.mock("@/editor/api", async (orig) => ({
  ...(await orig<typeof import("@/editor/api")>()),
  whenSynced: async () => {},
}));
vi.mock("./lsp", async (orig) => ({
  ...(await orig<typeof import("./lsp")>()),
  docOf: () => ({ doc: 7, path: "/p/Program.cs", language: "csharp" }),
}));

const { chooseRoslynAction } = await import("./roslynActions");

/** The shape `roslyn-language-server` 5.13 answers. */
const entry = (group: string, title: string) => ({
  title,
  kind: "quickfix",
  data: { CodeActionPath: ["Suppress or configure issues", group, title] },
});
const parent = {
  title: "Suppress or configure issues",
  kind: "quickfix",
  diagnostics: [],
  isPreferred: false,
  disabledReason: null,
  edit: null,
  command: null,
  data: null,
  server: 3,
} as CodeAction;
const view = { state: EditorState.create({ doc: "class C;" }), themeClasses: "" } as never;

describe("Roslyn's nested code actions", () => {
  it("lists the entries by group without Fix All, then resolves and applies the chosen one", async () => {
    const args = [
      {
        NestedCodeActions: [
          entry("Suppress CS8618", "in Source"),
          {
            ...entry("Suppress CS8618", "Fix All: in Source"),
            command: { title: "", command: "roslyn.client.fixAllCodeAction" },
          },
          entry("Configure CS8618 severity", "None"),
          entry("Configure CS8618 severity", "Error"),
        ],
      },
    ];
    expect(await chooseRoslynAction(view, args, parent)).toBe(true);
    const { title, items } = popups[0]!;
    expect(title).toBe("Suppress or configure issues");
    expect(items.map((i) => `${i.section.label} / ${i.label}`)).toEqual([
      "Suppress CS8618 / in Source",
      "Configure CS8618 severity / None",
      "Configure CS8618 severity / Error",
    ]);

    void items[2]!.run();
    await vi.waitFor(() => expect(lspExecuteCodeAction).toHaveBeenCalled());
    expect(lspResolveCodeAction.mock.calls[0]![1]).toMatchObject({ title: "Error", server: 3, edit: null });
    expect(lspExecuteCodeAction.mock.calls[0]![2]).toMatchObject({ data: args[0]!.NestedCodeActions[3]!.data, edit });
  });

  it("leaves arguments it does not know to the server", async () => {
    expect(await chooseRoslynAction(view, ["x"], parent)).toBe(false);
    expect(await chooseRoslynAction(view, [], parent)).toBe(false);
  });
});
