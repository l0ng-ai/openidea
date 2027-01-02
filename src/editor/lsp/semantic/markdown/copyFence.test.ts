import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { clipboardHistory } from "@/editor/core/clipboardHistory";
import { markdownSupport } from "@/editor/core/cm/markdown";
import * as contributions from "@/workbench/contributions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const writeClipboardText = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("@/platform/clipboard", async (original) => ({
  ...(await original<typeof import("@/platform/clipboard")>()),
  writeClipboardText,
}));

const views: EditorView[] = [];

await ensureLanguageSemantics("markdown");

beforeEach(() => writeClipboardText.mockClear());
afterEach(() => {
  vi.restoreAllMocks();
  for (const view of views.splice(0)) view.destroy();
});

/** The intention with the caret at `¦`. */
function intention(marked: string) {
  const caret = marked.indexOf("¦");
  const state = EditorState.create({
    doc: marked.replace("¦", ""),
    selection: { anchor: caret },
    extensions: [markdownSupport(() => null)],
  });
  const view = new EditorView({ state });
  views.push(view);
  return languageSemantics("markdown")
    ?.intentions?.(view)
    .find((i) => i.label === "Copy code fence content to the clipboard");
}

/** What the intention copies, or null when it is not offered. */
async function copied(marked: string): Promise<string | null> {
  const found = intention(marked);
  if (!found) return null;
  writeClipboardText.mockClear();
  await found.run();
  expect(writeClipboardText).toHaveBeenCalledOnce();
  return writeClipboardText.mock.calls[0]![0];
}

describe("Markdown Copy code fence content", () => {
  it.each(["¦```sh\na\n\n  b\n```", "```s¦h\na\n\n  b\n```", "```sh\na\n¦\n  b\n```", "```sh\na\n\n  b\n```¦"])(
    "copies the code from anywhere in the block: %j",
    async (block) => expect(await copied(`text\n\n${block}\n\ntext`)).toBe("a\n\n  b"),
  );

  it("keeps blank lines at the ends and trailing spaces", async () => {
    expect(await copied("```\n\na  ¦\n\n```")).toBe("\na  \n");
  });

  it("is not offered outside a block or in an empty one", async () => {
    for (const text of ["¦", "a¦\n```\nb\n```", "```\nb\n```\n¦a", "```\n¦```", "    in¦dented", "`co¦de`"])
      // oxlint-disable-next-line no-await-in-loop -- one clipboard
      expect(await copied(text), text).toBeNull();
  });

  it("copies the block at the caret, not its neighbour", async () => {
    expect(await copied("```\na\n```\n¦```\nb\n```")).toBe("b");
    expect(await copied("```\na\n```¦\n```\nb\n```")).toBe("a");
  });

  it("takes tildes and longer fences with fences in the code", async () => {
    expect(await copied("~~~md\n```\n¦a\n```\n~~~")).toBe("```\na\n```");
    expect(await copied("````\n¦```\n````")).toBe("```");
  });

  it("drops the indentation of a list or the fence", async () => {
    expect(await copied("- a\n\n  ```\n  if x:\n¦\n      y\n  ```")).toBe("if x:\n\n    y");
    expect(await copied("- a\n\n¦  ```\n  b\n  ```")).toBe("b");
    expect(await copied("10. ```\n    ¦a\n      b\n    ```")).toBe("a\n  b");
    expect(await copied("  ```\n  ¦a\n b\n    c\n  ```")).toBe("a\nb\n  c");
  });

  it("keeps the part of a tab that belongs to the code", async () => {
    expect(await copied("```\n\t¦a\n```")).toBe("\ta");
    expect(await copied("- ```\n\t¦a\n  ```")).toBe("  a");
  });

  it("drops block quote marks but keeps those of the code", async () => {
    expect(await copied("> ```\n> ¦a\n>\n>b\n> > c\n> ```")).toBe("a\n\nb\n> c");
    expect(await copied("> - > ```\n>   > ¦a\n>   >   b\n>   > ```")).toBe("a\n  b");
    expect(await copied("```\n¦> a\n```")).toBe("> a");
  });

  it("takes a block without a closing fence up to its end", async () => {
    expect(await copied("```\n¦a\nb\n")).toBe("a\nb");
    expect(await copied("```\n¦a\nb")).toBe("a\nb");
    expect(await copied("> ```\n> ¦a\n\ntext")).toBe("a");
    expect(await copied("- ```\n  ¦a\n\ntext")).toBe("a");
  });

  it("does not need the rest of a large file parsed", async () => {
    const text = "some *text* with `code`\n\n".repeat(200_000);
    expect(await copied(`\`\`\`\n¦a\n\`\`\`\n\n${text}`)).toBe("a");
    const code = "line\n".repeat(20_000);
    expect(await copied(`- a\n\n  ¦\`\`\`\n${code.replace(/^(?=l)/gm, "  ")}  \`\`\`\n\n${text}`)).toBe(
      code.slice(0, -1),
    );
  });

  it("adds the code to the clipboard history", async () => {
    await copied("```\n¦one value\n```");
    expect(clipboardHistory()[0]?.text).toBe("one value");
  });

  it("reports a clipboard that can't be written", async () => {
    const notify = vi.fn();
    vi.spyOn(contributions, "notifications").mockReturnValue({ notify });
    writeClipboardText.mockRejectedValueOnce(new Error("denied"));
    await intention("```\n¦a\n```")!.run();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "denied" }));
  });
});
