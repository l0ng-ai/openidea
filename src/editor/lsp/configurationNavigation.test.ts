import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands, Location } from "@/platform/ipc";

const lspGoto = vi.hoisted(() => vi.fn<typeof commands.lspGoto>());
const lspGotoDefinition = vi.hoisted(() => vi.fn<typeof commands.lspGotoDefinition>());
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, lspGoto, lspGotoDefinition } };
});
const { emitLocalIdeEvent } = await import("@/platform/ipc");
const { _emitEditorEvent } = await import("@/editor/api");
const { lspDoc } = await import("./lsp");
const { navigationExtension } = await import("./navigation");
const { requestNavigation, invalidateConfigurationNavigation, installConfigurationNavigationEvents, navigationWord } =
  await import("./configurationNavigation");

const target: Location = {
  path: "/p/Config.java",
  uri: null,
  range: { start: { line: 3, col: 4 }, end: { line: 3, col: 9 } },
};
const views: EditorView[] = [];
function editor(doc = 1, language = "yaml", text = "server:\n  port: 8080\n", path = `/p/${doc}.${language}`) {
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [lspDoc.of({ doc, path, language, uiMode: language, readOnly: false }), navigationExtension()],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

it("uses the whole Maven element value for the navigation underline", () => {
  const text = "    <artifactId>cdf-parent</artifactId>\n    <version>${revision}</version>";
  const view = editor(1, "xml", text, "/p/pom.xml");
  const parent = text.indexOf("cdf-parent");
  for (const offset of [parent, parent + 3, parent + 4, parent + "cdf-parent".length]) {
    const range = navigationWord(view, offset)!;
    expect(view.state.sliceDoc(range.from, range.to)).toBe("cdf-parent");
  }
  const revision = text.indexOf("${revision}");
  const range = navigationWord(view, revision + 4)!;
  expect(view.state.sliceDoc(range.from, range.to)).toBe("${revision}");

  const multiline = "<artifactId>\n    cdf-parent\n  </artifactId>";
  const multilineView = editor(2, "xml", multiline, "/p/multiline/pom.xml");
  const multilineRange = navigationWord(multilineView, multiline.indexOf("parent"))!;
  expect(multilineView.state.sliceDoc(multilineRange.from, multilineRange.to)).toBe("cdf-parent");
});

it("uses the whole Java identifier, $ included, for the navigation underline", async () => {
  const { findLanguageDescription, loadSupport } = await import("@/editor/core/cm/languages");
  const java = (await loadSupport(findLanguageDescription("Java", "")!))!;
  const text = "class A { int my$var = 1; }";
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [lspDoc.of({ doc: 1, path: "/p/A.java", language: "java", uiMode: "java", readOnly: false }), java],
    }),
    parent: document.body,
  });
  views.push(view);
  const range = navigationWord(view, text.indexOf("var"))!;
  expect(view.state.sliceDoc(range.from, range.to)).toBe("my$var");
});

it("keeps a supplementary-plane letter in a configuration key", () => {
  const view = editor(1, "yaml", "𠮷key: 1\n");
  const range = navigationWord(view, 2)!;
  expect(view.state.sliceDoc(range.from, range.to)).toBe("𠮷key");
});

let off: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  invalidateConfigurationNavigation();
  lspGoto.mockReset().mockResolvedValue({ status: "ok", data: [target] });
  lspGotoDefinition.mockReset().mockImplementation(async (doc, pos, exact) => {
    const answer = await lspGoto(doc, pos, "definition", exact);
    if (answer.status !== "ok") return answer;
    return { status: "ok", data: { targets: answer.data, origin: null } };
  });
  off = installConfigurationNavigationEvents();
});
afterEach(() => {
  off();
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
});

describe("configuration navigation result reuse", () => {
  it.each(["yaml", "properties"])("%s names include separators but exclude syntax and adjacent values", (language) => {
    const view = editor(1, language, '  "spring.datasource.driver-class-name": example.Driver');
    for (const offset of [3, 9, 20, 26, 32, 35]) {
      const range = navigationWord(view, offset)!;
      expect(view.state.sliceDoc(range.from, range.to)).toBe("spring.datasource.driver-class-name");
    }
    expect(navigationWord(view, 1)).toBeNull();
    expect(navigationWord(view, 39)).toBeNull();
  });

  it("shares an in-flight hover lookup across the word, and a click rides its positive answer", async () => {
    let resolve!: (r: Awaited<ReturnType<typeof commands.lspGoto>>) => void;
    lspGoto.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const view = editor();
    const hover = requestNavigation(view, 10, "definition");
    const also = requestNavigation(view, 11, "definition");
    expect(also).toBe(hover);
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
    resolve({ status: "ok", data: [target] });
    expect(await hover).toEqual([target]);
    // The click rides the hover's answer instead of asking again.
    expect(await requestNavigation(view, 12, "definition", true)).toEqual([target]);
    expect(lspGoto).toHaveBeenCalledOnce();
    // So does a later hover of the same word.
    expect(await requestNavigation(view, 10, "definition")).toEqual([target]);
    expect(lspGoto).toHaveBeenCalledOnce();
  });

  it("asks exactly when the hover found nothing", async () => {
    lspGoto.mockResolvedValueOnce({ status: "ok", data: [] });
    const view = editor();
    expect(await requestNavigation(view, 10, "definition")).toEqual([]);
    // A hover's miss must not answer the click: the exact ask may flip a
    // revision's servers and find the target the hover stayed silent about.
    expect(await requestNavigation(view, 10, "definition", true)).toEqual([target]);
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("keeps separate editors of the same document isolated", async () => {
    const view = editor();
    await requestNavigation(view, 10, "definition");
    await requestNavigation(editor(), 11, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("keeps different keys and documents separate", async () => {
    const view = editor();
    await requestNavigation(view, 1, "definition");
    await requestNavigation(view, 10, "definition");
    await requestNavigation(editor(2), 10, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(3);
  });

  it.each(["java", "typescript"])("shares %s native navigation per word", async (language) => {
    const view = editor(1, language, "value");
    await requestNavigation(view, 1, "definition");
    await requestNavigation(view, 3, "definition");
    expect(lspGoto).toHaveBeenCalledExactlyOnceWith(1, { line: 0, col: 1 }, "definition", false);
  });

  it("discards a native answer that raced an edit and asks again afterwards", async () => {
    let resolve!: (r: Awaited<ReturnType<typeof commands.lspGoto>>) => void;
    lspGoto.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const view = editor(1, "java", "value other");
    const pending = requestNavigation(view, 1, "definition");
    const rejected = expect(pending).rejects.toMatchObject({ kind: "cancelled" });
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
    view.dispatch({ changes: { from: 11, insert: " x" } });
    resolve({ status: "ok", data: [target] });
    await rejected;
    await requestNavigation(view, 1, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("does not reuse an answer after replacing the editor state with equal text", async () => {
    const view = editor(1, "java", "value");
    await requestNavigation(view, 1, "definition");
    view.setState(
      EditorState.create({
        doc: "value",
        extensions: [lspDoc.of({ doc: 1, path: "/p/1.java", language: "java", uiMode: "Java", readOnly: false })],
      }),
    );
    await requestNavigation(view, 1, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("does not share implementations, whose search streams on its own", async () => {
    const view = editor(1, "java", "value");
    await requestNavigation(view, 1, "implementation");
    await requestNavigation(view, 1, "implementation");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("does not mix definition with other navigation kinds", async () => {
    const view = editor();
    await requestNavigation(view, 10, "definition");
    await requestNavigation(view, 10, "typeDefinition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("invalidates on edits to another open Java document, before its IPC sync", async () => {
    const view = editor();
    const java = editor(2, "java", "class Config {}");
    await requestNavigation(view, 10, "definition");
    java.dispatch({ changes: { from: 6, to: 12, insert: "Changed" } });
    await requestNavigation(view, 10, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it.each([
    { type: "fsChanged", created: [], modified: ["/p/Config.java"], removed: [] },
    { type: "fsChanged", created: [], modified: [], removed: ["/p/Config.java"] },
    { type: "docPatched", doc: 2, baseVersion: 1, version: 2, changes: [] },
    { type: "languageServer", server: 1, name: "jdtls", status: "starting", message: null },
    { type: "lspRefresh", server: 1, kind: "codeLens" },
    { type: "excludedDirsChanged", dirs: ["/p/target"] },
  ] as const)("invalidates on $type", async (event) => {
    const view = editor();
    await requestNavigation(view, 10, "definition");
    emitLocalIdeEvent(event as Parameters<typeof emitLocalIdeEvent>[0]);
    await requestNavigation(view, 10, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("does not invalidate just because navigation opened a clean target", async () => {
    const view = editor();
    await requestNavigation(view, 10, "definition");
    _emitEditorEvent({ type: "docOpened", doc: 2, path: target.path, language: "java" });
    await requestNavigation(view, 10, "definition");
    expect(lspGoto).toHaveBeenCalledOnce();
    _emitEditorEvent({ type: "docClosed", doc: 2, path: target.path });
    await requestNavigation(view, 10, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("discards in-flight results when dependencies change", async () => {
    let resolve!: (r: Awaited<ReturnType<typeof commands.lspGoto>>) => void;
    lspGoto.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const view = editor();
    const pending = requestNavigation(view, 10, "definition");
    const rejected = expect(pending).rejects.toMatchObject({ kind: "cancelled" });
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
    invalidateConfigurationNavigation();
    resolve({ status: "ok", data: [target] });
    await rejected;
    await requestNavigation(view, 10, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it.each(["settled", "refresh", "fsChanged", "excludedDirsChanged"])(
    "does not swallow an in-flight click on a %s event",
    async (event) => {
      let resolve!: (r: Awaited<ReturnType<typeof commands.lspGoto>>) => void;
      lspGoto.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
      const view = editor();
      const pending = requestNavigation(view, 10, "definition");
      await vi.waitFor(() => expect(lspGoto).toHaveBeenCalledOnce());
      if (event === "settled") {
        emitLocalIdeEvent({ type: "languageServer", server: 1, name: "jdtls", status: "busy", message: null });
        vi.setSystemTime(Date.now() + 1600);
        emitLocalIdeEvent({ type: "languageServer", server: 1, name: "jdtls", status: "ready", message: null });
      } else if (event === "refresh") emitLocalIdeEvent({ type: "lspRefresh", server: 1, kind: "codeLens" });
      // The build writing its output right after an edit.
      else if (event === "fsChanged")
        emitLocalIdeEvent({
          type: "fsChanged",
          created: ["/p/target/classes/Config.class"],
          modified: [],
          removed: [],
        });
      else emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/target"] });
      resolve({ status: "ok", data: [target] });
      expect(await pending).toEqual([target]);
      await requestNavigation(view, 10, "definition");
      expect(lspGoto).toHaveBeenCalledTimes(2);
    },
  );

  it("does not retain errors or missing targets during import", async () => {
    const view = editor();
    lspGoto.mockResolvedValueOnce({ status: "error", error: { kind: "protocol", message: "timeout" } });
    await expect(requestNavigation(view, 10, "definition")).rejects.toThrow("timeout");
    lspGoto.mockResolvedValueOnce({ status: "ok", data: [] });
    expect(await requestNavigation(view, 10, "definition")).toEqual([]);
    expect(await requestNavigation(view, 10, "definition")).toEqual([target]);
    expect(lspGoto).toHaveBeenCalledTimes(3);
  });

  it("expires results when a server did not report a change", async () => {
    const view = editor();
    await requestNavigation(view, 10, "definition");
    vi.setSystemTime(Date.now() + 30_001);
    await requestNavigation(view, 10, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });

  it("bounds retained entries", async () => {
    const view = editor(1, "properties", Array.from({ length: 130 }, (_, i) => `key${i}=x\n`).join(""));
    await Promise.all(
      Array.from({ length: 130 }, (_, i) => requestNavigation(view, view.state.doc.line(i + 1).from, "definition")),
    );
    await requestNavigation(view, 0, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(131);
  });

  it("bounds retained locations even for large multi-target answers", async () => {
    const view = editor();
    lspGoto.mockResolvedValueOnce({ status: "ok", data: Array.from({ length: 4097 }, () => target) });
    await requestNavigation(view, 10, "definition");
    await requestNavigation(view, 10, "definition");
    expect(lspGoto).toHaveBeenCalledTimes(2);
  });
});
