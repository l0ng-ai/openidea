import { describe, expect, it, vi } from "vitest";
import type { Command } from "@/bindings";

const lspMoveToFileTargets = vi.fn(async (_request: number, _doc: number, _command: Command) => ({
  status: "ok" as const,
  data: ["/p/src/util.ts", "/p/src/strings.ts", "/p/src/app.ts"],
}));
const lspExecuteCommand = vi.fn(async (_doc: number, _command: Command) => ({ status: "ok" as const, data: null }));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, lspMoveToFileTargets, lspExecuteCommand } };
});
vi.mock("@/editor/api", async (orig) => ({
  ...(await orig<typeof import("@/editor/api")>()),
  whenSynced: async () => {},
}));
const popups: { items: { label: string; run: () => void }[] }[] = [];
vi.mock("./popupStore", async (orig) => ({
  ...(await orig<typeof import("./popupStore")>()),
  caretAnchor: () => ({ x: 0, y: 0 }),
  openPopup: (p: (typeof popups)[number]) => popups.push(p),
}));
vi.mock("./lsp", async (orig) => ({
  ...(await orig<typeof import("./lsp")>()),
  docOf: () => ({ doc: 7, path: "/p/src/util.ts", language: "typescript" }),
}));

const { moveToFile } = await import("./typescriptCommands");

describe("Move to File", () => {
  it("offers tsserver's files but the source, then runs the command with the chosen one", async () => {
    const action = { name: "Move to file", kind: "refactor.move.file" };
    const range = { start: { line: 6, character: 16 }, end: { line: 6, character: 16 } };
    const args = [action, "file:///p/src/util.ts", range];
    const view = { state: { selection: { main: { head: 0 } } } } as never;
    expect(await moveToFile(view, args)).toBe(true);
    expect(lspMoveToFileTargets.mock.calls[0]![2].arguments).toEqual(args);
    const items = popups[0]!.items;
    expect(items.map((i) => i.label)).toEqual(["strings.ts", "app.ts", "Choose File…"]);
    items[0]!.run();
    await vi.waitFor(() => expect(lspExecuteCommand).toHaveBeenCalled());
    expect(lspExecuteCommand.mock.calls[0]).toEqual([
      7,
      {
        title: "Move to file",
        command: "_typescript.moveToFileRefactoring",
        arguments: [...args, "/p/src/strings.ts"],
      },
    ]);
  });
});
