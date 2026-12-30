import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { commands } from "@/platform/ipc";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { clearPendingReads, readFileLines, targetLabel } from "./files";

const ipc = vi.hoisted(() => ({ fsReadText: vi.fn<typeof commands.fsReadText>() }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, fsReadText: ipc.fsReadText } };
});
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

describe("targetLabel", () => {
  const at = (line: string, needle: string) => targetLabel(line, line.indexOf(needle));

  it.each([
    // Spring configuration consumers start at the string literal, not a name.
    ['    @Value("${app.name}") private String appName;', '"${app', '"${app.name}"'],
    ["    @Value('${app.name}') String appName", "'${app", "'${app.name}'"],
    ["  const key = `app.${env}`;", "`app", "`app.${env}`"],
    ['    String s = "say \\"hi\\"" + x;', '"say', '"say \\"hi\\""'],
    // Unterminated (multi-line) literals end at the line end.
    ['    String block = "unterminated', '"unterminated', '"unterminated'],
    // Ordinary declarations keep the identifier.
    ["    private String appName;", "appName", "appName"],
    ["  public int getTimeOut() { return timeOut; }", "getTimeOut", "getTimeOut"],
    ["  int $inner = 1;", "$inner", "$inner"],
    ["  time-out: 30", "time", "time"],
  ])("%s", (line, needle, expected) => {
    expect(at(line, needle)).toBe(expected);
  });

  it("shortens long literals", () => {
    const line = `x("${"a".repeat(100)}")`;
    const label = targetLabel(line, 2)!;
    expect(label).toHaveLength(60);
    expect(label.endsWith("…")).toBe(true);
  });

  it("has no label for empty literals, numbers or blank positions", () => {
    expect(targetLabel('  x = "";', 6)).toBeNull();
    expect(targetLabel("  port: 8080", 8)).toBeNull();
    expect(targetLabel("   ", 1)).toBeNull();
  });
});

const ok = (data: string) => ({ status: "ok" as const, data });
const notFound = () => ({
  status: "error" as const,
  error: { kind: "notFound" as const, message: "missing" },
});

const handles: TextEditorHandle[] = [];

function openEditor(doc: number, path: string, lines: string[]): void {
  const handle = {
    view: { state: { doc: { toJSON: () => lines } } },
    ctx: { doc, path },
  } as unknown as TextEditorHandle;
  handles.push(handle);
  _addEditor(handle);
}

describe("readFileLines in-flight reads", () => {
  beforeEach(() => {
    clearPendingReads();
    ipc.fsReadText.mockReset();
  });

  afterEach(() => {
    for (const handle of handles.splice(0)) _removeEditor(handle);
    clearPendingReads();
  });

  it("shares one backend read between parallel calls and reads again afterwards", async () => {
    let answer!: (value: ReturnType<typeof ok>) => void;
    ipc.fsReadText.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const first = readFileLines("C:\\p\\a.ts");
    const second = readFileLines("C:/p/a.ts");
    answer(ok("text"));
    expect(await Promise.all([first, second])).toEqual([["text"], ["text"]]);
    expect(ipc.fsReadText).toHaveBeenCalledTimes(1);
    ipc.fsReadText.mockResolvedValueOnce(ok("changed"));
    expect(await readFileLines("C:/p/a.ts")).toEqual(["changed"]);
    expect(ipc.fsReadText).toHaveBeenCalledTimes(2);
  });

  it("returns an editor's lines when the file is opened while the read is in flight", async () => {
    let answer!: (value: ReturnType<typeof ok>) => void;
    ipc.fsReadText.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const reading = readFileLines("/p/a.ts");
    openEditor(3, "/p/a.ts", ["unsaved"]);
    answer(ok("disk"));
    expect(await reading).toEqual(["unsaved"]);
    expect(await readFileLines("/p/a.ts")).toEqual(["unsaved"]);
    expect(ipc.fsReadText).toHaveBeenCalledTimes(1);
  });

  it("returns an open editor's lines without a backend read", async () => {
    openEditor(7, "/p/a.ts", ["unsaved"]);
    expect(await readFileLines("/p/a.ts")).toEqual(["unsaved"]);
    expect(ipc.fsReadText).not.toHaveBeenCalled();
  });

  it("does not keep a failed read", async () => {
    ipc.fsReadText.mockResolvedValueOnce(notFound()).mockResolvedValueOnce(ok("back"));
    expect(await readFileLines("/p/a.ts")).toBeNull();
    expect(await readFileLines("/p/a.ts")).toEqual(["back"]);
    expect(ipc.fsReadText).toHaveBeenCalledTimes(2);
  });
});
