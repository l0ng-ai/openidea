import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { menuGroupItems, provideNotificationService } from "@/workbench/contributions";
import { activate } from "./index";

const boot = vi.hoisted(() => ({
  agree: true,
  shared: [] as string[],
  asked: [] as string[],
  opened: [] as string[],
  share: null as null | (() => Promise<string>),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...m,
    call: async (p: Promise<unknown>) => await p,
    commands: {
      ...m.commands,
      fsReadText: async (path: string) => {
        if (path === "/p/gone.go") throw new Error("no such file");
        return `// disk ${path}`;
      },
      goPlaygroundShare: async (text: string) => {
        boot.shared.push(text);
        return boot.share ? boot.share() : "https://go.dev/play/p/abc";
      },
    },
  };
});
vi.mock("@/workbench/messages", () => ({
  confirm: async ({ message }: { message: string }) => {
    boot.asked.push(message);
    return boot.agree;
  },
}));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: async (url: string) => void boot.opened.push(url) }));

const ID = "go.openInPlayground";
const MAIN = "package main\n\nfunc main() {}\n";
const notes: { level: string; title: string; body?: unknown }[] = [];
let cleanup: (() => void)[] = [];

function edit(path: string, doc: string, language = "go", ranges: [number, number][] = []) {
  const selection = ranges.length
    ? EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b)))
    : undefined;
  const state = EditorState.create({ doc, selection, extensions: EditorState.allowMultipleSelections.of(true) });
  const handle = { view: { state }, ctx: { path, language } } as unknown as TextEditorHandle;
  _addEditor(handle);
  _setActiveEditor(handle);
  cleanup.push(() => {
    _removeEditor(handle);
    _setActiveEditor(null);
  });
}

beforeEach(() => {
  Object.assign(boot, { agree: true, shared: [], asked: [], opened: [], share: null });
  notes.length = 0;
  provideNotificationService({ notify: (n: (typeof notes)[number]) => void notes.push(n) } as never);
  cleanup = [activate()];
});
afterEach(() => {
  for (const fn of cleanup.reverse()) fn();
});

describe("Open in Go Playground", () => {
  it("shares the whole file, opens its page and names the file in the question", async () => {
    edit("/p/main.go", MAIN);
    await executeAction(ID);
    expect(boot.shared).toEqual([MAIN]);
    expect(boot.asked[0]).toContain("'main.go' will be uploaded to go.dev/play");
    expect(boot.opened).toEqual(["https://go.dev/play/p/abc"]);
    expect(notes).toMatchObject([{ level: "info", body: "https://go.dev/play/p/abc" }]);
  });

  it("shares only what is selected, every range of it", async () => {
    edit("/p/main.go", MAIN, "go", [
      [0, 12],
      [13, 13],
      [14, 28],
    ]);
    await executeAction(ID);
    expect(boot.shared).toEqual(["package main\nfunc main() {}"]);
    expect(boot.asked[0]).toContain("The selected code");
  });

  it("uploads nothing when the question is cancelled or there is no code", async () => {
    boot.agree = false;
    edit("/p/main.go", MAIN);
    await executeAction(ID);
    expect(boot.asked).toHaveLength(1);
    edit("/p/empty.go", " \n");
    await executeAction(ID);
    expect(boot.asked).toHaveLength(1);
    expect(notes).toMatchObject([{ level: "warning" }]);
    expect(boot.shared).toEqual([]);
    expect(boot.opened).toEqual([]);
  });

  it("takes the file a menu names, with its unsaved edits, whatever editor is active", async () => {
    edit("/p/edited.go", MAIN, "go", [[0, 7]]);
    edit("/p/app.ts", "let a = 1;", "typescript");
    await executeAction(ID, "/p/edited.go");
    await executeAction(ID, "/p/closed.go");
    expect(boot.shared).toEqual([MAIN, "// disk /p/closed.go"]);
  });

  it("reports a failed upload and an unreadable file, and opens nothing", async () => {
    boot.share = () => Promise.reject(new Error("Go Playground: 413 Payload Too Large Snippet is too large"));
    edit("/p/main.go", MAIN);
    await executeAction(ID);
    await executeAction(ID, "/p/gone.go");
    expect(notes).toMatchObject([
      { level: "error", body: "Go Playground: 413 Payload Too Large Snippet is too large" },
      { level: "error", body: "no such file" },
    ]);
    expect(boot.opened).toEqual([]);
  });

  it("is enabled for Go code only", () => {
    const enabled = (arg?: unknown) => isActionEnabled(getAction(ID)!, undefined, arg);
    expect(enabled()).toBe(false);
    edit("/p/app.ts", "let a = 1;", "typescript");
    expect(enabled()).toBe(false);
    expect(enabled("/p/main.go")).toBe(true);
    expect(enabled("/p/go.mod")).toBe(false);
    edit("/p/main.go", MAIN);
    expect(enabled()).toBe(true);
  });

  it("is in Open In of one Go file: the editor's shares the selection, the others the file", () => {
    const args = (ctx: Parameters<typeof menuGroupItems>[1]) =>
      menuGroupItems("openIn", ctx).flatMap((i) => ("action" in i && i.action === ID ? [i.arg] : []));
    expect(args({ paths: ["/p/main.go"] })).toEqual(["/p/main.go"]);
    expect(args({ paths: ["/p/main.go"], line: 0 })).toEqual([undefined]);
    expect(args({ paths: ["/p/a.go", "/p/b.go"] })).toEqual([]);
    expect(args({ paths: ["/p/dir.go"], dirs: [true] })).toEqual([]);
    expect(args({ paths: ["/p/go.mod"] })).toEqual([]);
    expect(args({ paths: [] })).toEqual([]);
  });
});
