import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { acceptCompletion, completionStatus, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import type { CompletionItem } from "@/bindings";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { setInvokeRoute } from "@/platform/tauriCore";
import { clearBackoffs } from "./availability";
import { completionExtension, explicitCompletion } from "./completion";
import { buildFStringVirtualRequest, pythonFStringOccurrence } from "./fstringCompletion";
import { lspDoc } from "./lsp";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: (await import("@/test/channel")).TestChannel,
}));

function item(over: Partial<CompletionItem> = {}): CompletionItem {
  return {
    label: "name",
    labelDetail: null,
    labelDescription: null,
    detail: null,
    kind: "variable",
    documentation: null,
    sortText: null,
    filterText: null,
    preselect: false,
    deprecated: false,
    insertText: "name",
    isSnippet: false,
    replaceRange: null,
    replaceRangeTab: null,
    additionalEdits: [],
    commitCharacters: [],
    command: null,
    data: null,
    server: 1,
    ...over,
  };
}

/** `text` with `|` marking the caret. */
function marked(markedText: string): { text: string; pos: number } {
  const pos = markedText.indexOf("|");
  return { text: markedText.replace("|", ""), pos };
}

describe("Python f-string completion detection", () => {
  it("finds a caret after `{` or inside an unclosed expression in a plain string", () => {
    for (const raw of [`s = "hello {|"`, `s = "hello {na|"`, `s = 'hello {na|'`, `s = """hello {na|"""`]) {
      const { text, pos } = marked(raw);
      const found = pythonFStringOccurrence(text, pos);
      expect(found, raw).not.toBeNull();
      expect(found!.fPrefix, raw).toBe("f");
      expect(found!.exprStart, raw).toBe(text.lastIndexOf("{"));
      expect(found!.hasClosingBrace, raw).toBe(false);
      expect(found!.caret, raw).toBe(pos);
    }
  });

  it("handles raw and unicode prefixes and a closing brace already typed", () => {
    const raw = marked(`s = r"hello {na|"`);
    const found = pythonFStringOccurrence(raw.text, raw.pos);
    expect(found).toMatchObject({ prefix: "r", fPrefix: "fr", hasClosingBrace: false });

    const upper = marked(`s = R"hello {na|"`);
    expect(pythonFStringOccurrence(upper.text, upper.pos)).toMatchObject({ prefix: "R", fPrefix: "fR" });

    const unicode = marked(`s = u"hello {na|"`);
    expect(pythonFStringOccurrence(unicode.text, unicode.pos)).toMatchObject({ prefix: "u", fPrefix: "f" });

    const closed = marked(`s = "hello {na|me}"`);
    expect(pythonFStringOccurrence(closed.text, closed.pos)).toMatchObject({
      exprStart: closed.text.indexOf("{"),
      hasClosingBrace: true,
    });
  });

  it("counts odd runs of braces as an expression and even runs as escaped text", () => {
    const escaped = marked(`s = "hello {{|"`);
    expect(pythonFStringOccurrence(escaped.text, escaped.pos)).toBeNull();
    const escapedName = marked(`s = "hello {{name}|"`);
    expect(pythonFStringOccurrence(escapedName.text, escapedName.pos)).toBeNull();
    const odd = marked(`s = "hello {{{na|"`);
    expect(pythonFStringOccurrence(odd.text, odd.pos)?.exprStart).toBe(odd.text.lastIndexOf("{"));
  });

  it("leaves the fields of a str.format call alone", () => {
    for (const raw of [`s = "{na|}".format(name=1)`, `s = ("{na|}") .format_map(m)`]) {
      const { text, pos } = marked(raw);
      expect(pythonFStringOccurrence(text, pos), raw).toBeNull();
    }
  });

  it("needs the open brace and caret on the same line", () => {
    const multiline = marked(`s = """hello\n{na|"""`);
    expect(pythonFStringOccurrence(multiline.text, multiline.pos)).not.toBeNull();
    const crossed = marked(`s = """hello {na\n|"""`);
    expect(pythonFStringOccurrence(crossed.text, crossed.pos)).toBeNull();
  });

  it.each([
    `s = f"hello {na|"`,
    `s = f"hello {|}"`,
    `s = "hello {name}|"`,
    `s = "hello {{|"`,
    `s = b"hello {na|"`,
    `s = rb"hello {na|"`,
    `x = {|`,
    `# "hello {|"`,
  ])("does not trigger at %s", (raw) => {
    const { text, pos } = marked(raw);
    expect(pythonFStringOccurrence(text, pos)).toBeNull();
  });
});

describe("Python f-string virtual request", () => {
  it("adds the f prefix and inactive closing brace and maps item ranges to the real document", () => {
    const doc = `s = "hello {na"\n`;
    const caret = doc.indexOf("na") + 2;
    const occurrence = pythonFStringOccurrence(doc, caret)!;
    const request = buildFStringVirtualRequest(doc, occurrence);
    expect(request.text).toBe(`s = f"hello {na}"\n`);
    expect(request.pos).toEqual({ line: 0, col: 15 });
    expect(request.info).toEqual({ prefixFrom: 4, prefixTo: 4, insertPrefix: "f", closeAt: 14 });
    const mapped = request.mapItem(
      item({
        replaceRange: { start: { line: 0, col: 13 }, end: { line: 0, col: 15 } },
        additionalEdits: [{ range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, new_text: "import x\n" }],
      }),
    );
    expect(mapped.replaceRange).toEqual({ start: { line: 0, col: 12 }, end: { line: 0, col: 14 } });
    expect(mapped.additionalEdits[0]!.range).toEqual({
      start: { line: 0, col: 0 },
      end: { line: 0, col: 0 },
    });
  });

  it("keeps an existing closing brace and handles r and u prefixes", () => {
    const closedDoc = `s = "hello {na}"\n`;
    const closedCaret = closedDoc.indexOf("}")!;
    const closed = buildFStringVirtualRequest(closedDoc, pythonFStringOccurrence(closedDoc, closedCaret)!);
    expect(closed.text).toBe(`s = f"hello {na}"\n`);
    expect(closed.pos).toEqual({ line: 0, col: 15 });
    expect(closed.info.closeAt).toBeNull();

    const rawDoc = `s = r"hello {na"\n`;
    const rawCaret = rawDoc.lastIndexOf('"');
    const raw = buildFStringVirtualRequest(rawDoc, pythonFStringOccurrence(rawDoc, rawCaret)!);
    expect(raw.text).toBe(`s = fr"hello {na}"\n`);
    expect(raw.info).toEqual({ prefixFrom: 4, prefixTo: 5, insertPrefix: "fr", closeAt: 15 });

    const unicodeDoc = `s = u"hello {na"\n`;
    const unicodeCaret = unicodeDoc.lastIndexOf('"');
    const unicode = buildFStringVirtualRequest(unicodeDoc, pythonFStringOccurrence(unicodeDoc, unicodeCaret)!);
    expect(unicode.text).toBe(`s = f"hello {na}"\n`);
    expect(unicode.info).toEqual({ prefixFrom: 4, prefixTo: 5, insertPrefix: "f", closeAt: 15 });
  });
});

describe("Python f-string completion in the editor", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    setInvokeRoute(null);
    useProject.setState({ settings: null });
    clearBackoffs();
  });

  interface SnapshotCall {
    path: string;
    text: string;
    pos: { line: number; col: number };
  }

  type SnapshotReply = CompletionItem[] | (() => CompletionItem[] | Promise<CompletionItem[]>);

  function mountPython(doc: string, caret: number, snapshotReply: SnapshotReply, lspReply: CompletionItem[] = []) {
    // The tests accept explicitly themselves; a sole candidate would otherwise be auto-inserted after 80ms.
    useProject.setState({ settings: { editor: { completion: { autoInsertSingle: false } } } as unknown as Settings });
    const snapshotCalls: SnapshotCall[] = [];
    const lspCalls: unknown[] = [];
    const stats = { docTransactions: 0 };
    setInvokeRoute((cmd, args) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_snapshot_completion") {
        const call = args as unknown as SnapshotCall & { request: unknown };
        snapshotCalls.push({ path: call.path, text: call.text, pos: call.pos });
        return Promise.resolve(typeof snapshotReply === "function" ? snapshotReply() : snapshotReply);
      }
      if (cmd === "lsp_completion") {
        lspCalls.push(args);
        return Promise.resolve({ isIncomplete: false, items: lspReply });
      }
      return Promise.resolve(null);
    });
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: caret },
        extensions: [
          lspDoc.of({ doc: 981, path: "/p/main.py", language: "python", uiMode: "Python", readOnly: false }),
          completionExtension(),
          EditorView.updateListener.of((u) => {
            stats.docTransactions += u.transactions.filter((tr) => tr.docChanged).length;
          }),
        ],
      }),
      parent: document.body,
    });
    return { view, snapshotCalls, lspCalls, stats };
  }

  async function waitForLookup(target: EditorView, ...labels: string[]) {
    await vi.waitFor(() => expect(currentCompletions(target.state).map((c) => c.label)).toEqual(labels));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  it("asks the server with a virtual f-string and accepts all edits in one transaction", async () => {
    const doc = `s = "hello {"\n`;
    const caret = doc.indexOf("{") + 1;
    const { view: v, snapshotCalls, stats } = mountPython(doc, caret, [item()]);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]).toMatchObject({
      path: "/p/main.py",
      text: `s = f"hello {}"\n`,
      pos: { line: 0, col: 13 },
    });
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {name}"\n`);
    expect(v.state.selection.main.head).toBe(`s = f"hello {name}"`.indexOf("}") + 1);
    expect(stats.docTransactions).toBe(1);
  });

  it("maps the server's replace range back to the real document before accepting", async () => {
    const doc = `s = "hello {na"\n`;
    const caret = doc.indexOf("na") + 2;
    const reply = item({
      label: "name",
      insertText: "name",
      replaceRange: { start: { line: 0, col: 13 }, end: { line: 0, col: 15 } },
    });
    const { view: v, snapshotCalls, stats } = mountPython(doc, caret, [reply]);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]!.text).toBe(`s = f"hello {na}"\n`);
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {name}"\n`);
    expect(stats.docTransactions).toBe(1);
  });

  it("does not add a second closing brace when one is already there", async () => {
    const doc = `s = "hello {na}"\n`;
    const caret = doc.indexOf("}");
    const { view: v, snapshotCalls } = mountPython(doc, caret, [item()]);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]).toMatchObject({ text: `s = f"hello {na}"\n`, pos: { line: 0, col: 15 } });
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {name}"\n`);
  });

  it("converts a raw string with an fr prefix", async () => {
    const doc = `s = r"hello {na"\n`;
    const caret = doc.lastIndexOf('"');
    const { view: v, snapshotCalls } = mountPython(doc, caret, [item()]);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]!.text).toBe(`s = fr"hello {na}"\n`);
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = fr"hello {name}"\n`);
  });

  it("opens for a name typed after `{`, not for the brace alone", async () => {
    const doc = `s = "hello "\n`;
    const caret = doc.lastIndexOf('"');
    const { view: v, snapshotCalls } = mountPython(doc, caret, [item()]);
    const type = (at: number, insert: string) =>
      v.dispatch({ changes: { from: at, insert }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    type(caret, "{");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(snapshotCalls).toHaveLength(0);
    type(caret + 1, "n");
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    expect(snapshotCalls[0]).toMatchObject({ text: `s = f"hello {n}"\n`, pos: { line: 0, col: 14 } });
  });

  it("leaves completion inside an existing f-string on the normal LSP request", async () => {
    const doc = `s = f"hello {na}"\n`;
    const caret = doc.indexOf("}");
    const { view: v, snapshotCalls, lspCalls } = mountPython(doc, caret, [item()], [item()]);
    startCompletion(v);
    await vi.waitFor(() => expect(lspCalls).toHaveLength(1));
    expect(snapshotCalls).toHaveLength(0);
    await waitForLookup(v, "name");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {name}"\n`);
  });

  it("does not use f-string completion for a bytes literal", async () => {
    const doc = `s = b"hello {"\n`;
    const caret = doc.indexOf("{") + 1;
    const { view: v, snapshotCalls } = mountPython(doc, caret, [item()]);
    explicitCompletion(v);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(snapshotCalls).toHaveLength(0);
    expect(v.state.doc.toString()).toBe(doc);
  });

  const failureReplies: [string, () => CompletionItem[] | Promise<CompletionItem[]>][] = [
    ["empty server list", () => []],
    ["unavailable server", () => Promise.reject({ kind: "unavailable", message: "no server" })],
  ];

  it.each(failureReplies)("returns no suggestions without crashing on an %s", async (_name, reply) => {
    const doc = `s = "hello {"\n`;
    const caret = doc.indexOf("{") + 1;
    const { view: v, snapshotCalls } = mountPython(doc, caret, reply);
    explicitCompletion(v);
    await vi.waitFor(() => expect(snapshotCalls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(completionStatus(v.state)).toBeNull();
    expect(currentCompletions(v.state)).toHaveLength(0);
    expect(v.state.doc.toString()).toBe(doc);
  });

  it("inserts a snippet inside the completion transaction too", async () => {
    const doc = `s = "hello {"\n`;
    const caret = doc.indexOf("{") + 1;
    const snippet = item({
      label: "func",
      kind: "function",
      insertText: "func(${1:x})",
      isSnippet: true,
    });
    const { view: v, stats } = mountPython(doc, caret, [snippet]);
    explicitCompletion(v);
    await waitForLookup(v, "func");
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(`s = f"hello {func(x)}"\n`);
    expect(stats.docTransactions).toBe(1);
  });
});
