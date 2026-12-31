import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { clipboardHistory } from "@/editor/core/clipboardHistory";
import * as contributions from "@/workbench/contributions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const writeClipboardText = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("@/platform/clipboard", async (original) => ({
  ...(await original<typeof import("@/platform/clipboard")>()),
  writeClipboardText,
}));

const views: EditorView[] = [];

await ensureLanguageSemantics("properties");

beforeEach(() => writeClipboardText.mockClear());
afterEach(() => {
  vi.restoreAllMocks();
  for (const view of views.splice(0)) view.destroy();
});

/** The intentions with the caret at `|`, or with the text between two of them selected. */
function intentions(marked: string) {
  const [before, selected, after] = marked.split("|") as [string, string, string?];
  const state = EditorState.create({
    doc: before + selected + (after ?? ""),
    selection: { anchor: before.length, head: before.length + (after === undefined ? 0 : selected.length) },
  });
  const view = new EditorView({ state });
  views.push(view);
  return languageSemantics("properties")?.intentions?.(view) ?? [];
}

/** What each intention offered copies, by its label. */
async function copied(marked: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const { label, run } of intentions(marked)) {
    writeClipboardText.mockClear();
    // oxlint-disable-next-line no-await-in-loop -- each one writes to the same clipboard
    await run();
    expect(writeClipboardText).toHaveBeenCalledOnce();
    out[label] = writeClipboardText.mock.calls[0]![0];
  }
  return out;
}

const KEY = "Copy property key to the clipboard";
const VALUE = "Copy property value to the clipboard";

describe("Copy property key and value", () => {
  it("copies the entry at the caret, from its key, separator or value", async () => {
    const entry = { [KEY]: "message.text", [VALUE]: "Hello, World!" };
    for (const line of ["|message.text=Hello, World!", "message.text|=Hello, World!", "message.text=Hello, World!|"])
      // oxlint-disable-next-line no-await-in-loop -- one clipboard
      expect(await copied(`a=1\n${line}\nb=2`)).toEqual(entry);
  });

  it("takes the first separator and keeps the rest of the line as the value", async () => {
    expect(await copied("|url = jdbc:h2:mem:db;MODE=MySQL")).toEqual({
      [KEY]: "url",
      [VALUE]: "jdbc:h2:mem:db;MODE=MySQL",
    });
    expect(await copied("|path : = x")).toEqual({ [KEY]: "path", [VALUE]: "= x" });
    expect(await copied("  |name\tJohn Smith")).toEqual({ [KEY]: "name", [VALUE]: "John Smith" });
    expect(await copied("|note=# not a comment  ")).toEqual({ [KEY]: "note", [VALUE]: "# not a comment  " });
  });

  it("resolves escapes", async () => {
    expect(await copied(String.raw`|a\ b\:c\=d=caf\u00e9\t1\n2\\\q\ `)).toEqual({
      [KEY]: "a b:c=d",
      [VALUE]: "café\t1\n2\\q ",
    });
    expect(await copied(String.raw`|dir=\ C:\\temp\\`)).toEqual({ [KEY]: "dir", [VALUE]: " C:\\temp\\" });
  });

  it("joins the lines of a continued value, from any of them", async () => {
    const entry = { [KEY]: "text", [VALUE]: "one two# three" };
    expect(await copied("|text=one \\\n    two\\\n  # three\nnext=1")).toEqual(entry);
    expect(await copied("text=one \\\n    two\\\n  # th|ree\nnext=1")).toEqual(entry);
    expect(await copied("# note \\\n|next=1")).toEqual({ [KEY]: "next", [VALUE]: "1" });
  });

  it("offers only the part that is there", async () => {
    expect(await copied("|empty=")).toEqual({ [KEY]: "empty" });
    expect(await copied("|flag")).toEqual({ [KEY]: "flag" });
    expect(await copied("|=value")).toEqual({ [VALUE]: "value" });
    expect(await copied(String.raw`|bad=\u12`)).toEqual({ [KEY]: "bad" });
    expect(await copied(String.raw`|bad\u12=1`)).toEqual({});
  });

  it("is not offered on a comment or a blank line", async () => {
    for (const text of ["# a|=1", "  ! a|=1", "a=1\n|\nb=2", "|"])
      // oxlint-disable-next-line no-await-in-loop -- one clipboard
      expect(await copied(text)).toEqual({});
  });

  it("takes the entry a selection starts in", async () => {
    expect(await copied("|a=1\n|b=2")).toEqual({ [KEY]: "a", [VALUE]: "1" });
  });

  it("adds the text to the clipboard history", async () => {
    await copied("|a=one value");
    expect(clipboardHistory()[0]?.text).toBe("one value");
  });

  it("reports a clipboard that can't be written", async () => {
    const notify = vi.fn();
    vi.spyOn(contributions, "notifications").mockReturnValue({ notify });
    writeClipboardText.mockRejectedValueOnce(new Error("denied"));
    await intentions("|a=1")[0]!.run();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot access the clipboard", body: "denied" }),
    );
  });
});
