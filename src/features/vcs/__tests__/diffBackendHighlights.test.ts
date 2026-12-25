import { afterEach, describe, expect, it, vi } from "vitest";

const textHighlights = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      textHighlights: (path: string, text: string) => {
        textHighlights(path, text);
        // `.program` and `.wrap` are keywords, `3` a number (UTF-16 offsets, kind index).
        return Promise.resolve({
          status: "ok",
          data: { kinds: ["keyword", "number"], data: [0, 8, 0, 17, 18, 1] },
        });
      },
    },
  };
});

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { DocBackend, LanguageInfo } from "@/editor/core/backend";
import { _resetLanguages, loadLanguageInfos } from "@/editor/core/cm/languages";
import { languageFor, viewerBase } from "../cm";

const pio = { id: "pio", name: "PIO Assembly", extensions: ["pio"], uiMode: null } as unknown as LanguageInfo;
const backend = {
  languages: async () => [pio],
  languageOf: async (path: string) => ({ language: path.endsWith(".pio") ? "pio" : "plaintext" }),
} as Partial<DocBackend> as DocBackend;

afterEach(() => {
  _resetLanguages();
  textHighlights.mockReset();
});

// Issue #11684: a language without a CodeMirror mode (a plugin's syntax provider) lost its
// colours in diffs, which only loaded CodeMirror modes.
describe("diff panes of a language without a CodeMirror mode", () => {
  it("are coloured by the backend, as its editor is", async () => {
    await loadLanguageInfos(backend);
    const text = ".program sample\n.define COUNT 3\n";
    const language = await languageFor("/r/example.pio", ".program sample");
    expect(language).not.toBeNull();
    const view = new EditorView({
      state: EditorState.create({
        doc: text,
        extensions: [viewerBase({ readOnly: true, path: "/r/example.pio" }), language!],
      }),
    });
    await vi.waitFor(() => expect(view.contentDOM.querySelectorAll("span[class]").length).toBeGreaterThan(1));
    expect(textHighlights).toHaveBeenCalledWith("/r/example.pio", text);
    const keyword = [...view.contentDOM.querySelectorAll("span[class]")].find((s) => s.textContent === ".program");
    expect(keyword).toBeDefined();
    view.destroy();
  });

  it("leave plain text alone", async () => {
    await loadLanguageInfos(backend);
    expect(await languageFor("/r/notes.txt", "plain words")).toBeNull();
    expect(textHighlights).not.toHaveBeenCalled();
  });
});
