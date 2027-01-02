import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView, activateHover, getTooltip, hoverTooltip, showTooltip, tooltips } from "@codemirror/view";
import type { CardAction, DecorationSet, PluginInfo } from "@/bindings";
import { _addEditor, _removeEditor, type EditorDocContext, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import { loadMarkdown, renderMarkup } from "@/editor/lsp/markdown";
import { fileIconName, registerExternalIcons, themedFolderIconName } from "@/ui";
import { getFileDecoration } from "@/workbench/contributions";
import { commands } from "@/platform/ipc";
import { decorationExtension, setPluginDecorations, startPluginDecorations } from "../decorations";
import { createMemoryPluginsBackend, setPluginsBackend, tauriPluginsBackend } from "../backend";
import { usePlugins } from "../store";
import { capabilityDescription } from "../consent";
import { handleRuntimeEvent } from "../runtimeUi";
import { defineCoreUiPoints } from "../corePoints";
import { syncUiContributions } from "../projection";
import { projectMarkerIcon } from "../markerIcons";
import { hideContextMenu, useContextMenuStore } from "@/ui/Menu";

const { openUrl } = vi.hoisted(() => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

const ctx: EditorDocContext = {
  doc: 1,
  path: "/p/a.txt",
  language: "text",
  uiMode: null,
  readOnly: false,
};
let editor: TextEditorHandle;
const range = { start: { line: 0, col: 2 }, end: { line: 0, col: 4 } };
const set = (root = "/p"): DecorationSet => ({
  root,
  path: "/p/a.txt",
  setId: "test",
  tree: false,
  items: [
    {
      range,
      style: "highlight",
      hover: "hover",
      after: "<plain>",
      markdownHover: null,
    },
  ],
  file: null,
});
beforeEach(() => {
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  editor = {
    ctx,
    view: new EditorView({
      state: EditorState.create({
        doc: "😀text",
        extensions: [EditorState.allowMultipleSelections.of(true), decorationExtension(ctx)],
      }),
      parent: document.body,
    }),
  };
  _addEditor(editor);
});
afterEach(() => {
  setPluginDecorations("test", []);
  _removeEditor(editor);
  editor.view.destroy();
  useProject.setState({ project: null });
});

it("renders plain annotations, maps them through edits, and withdraws them", () => {
  setPluginDecorations("test", [set()]);
  expect(editor.view.dom.textContent).toContain("<plain>");
  // The range mark carries the hover on the code; the line-end message carries it too.
  expect(editor.view.dom.querySelector('[title="hover"]')?.textContent).toBe("te");
  const message = editor.view.dom.querySelector(".cm-plugin-after");
  expect(message?.firstElementChild?.textContent).toBe("<plain>");
  expect(message?.firstElementChild?.getAttribute("title")).toBe("hover");
  expect(editor.view.dom.querySelector("plain")).toBeNull();
  editor.view.dispatch({ changes: { from: 0, insert: "x" } });
  expect(editor.view.dom.querySelector('[title="hover"]')?.textContent).toBe("te");
  setPluginDecorations("test", []);
  expect(editor.view.dom.textContent).not.toContain("<plain>");
});

it("keeps mapped marks when a notice with the same set id is published or dismissed", () => {
  setPluginDecorations("test", [set()]);
  editor.view.dispatch({ changes: { from: 0, insert: "x" } });
  const banner = {
    ...set(),
    items: [],
    notice: { token: "1", source: "Build", content: { level: "info", text: "Ready", icon: null, actions: [] } },
  };
  setPluginDecorations("test", [set(), banner]);
  expect(editor.view.dom.querySelector('[title="hover"]')?.textContent).toBe("te");
  setPluginDecorations("test", [set()]);
  expect(editor.view.dom.querySelector('[title="hover"]')?.textContent).toBe("te");
});

it("draws inline labels over the character they mark without adding text, and maps them through edits", async () => {
  const at = (col: number) => ({ line: 0, col });
  const label = (
    text: string,
    col: number,
    colors: { foreground: string | null; background: string | null } | null = null,
  ) => ({
    range: { start: at(col), end: at(col) },
    style: "",
    hover: null,
    after: null,
    markdownHover: null,
    colors,
    label: text,
  });
  setPluginDecorations("test", [
    {
      ...set(),
      items: [label("a", 2), label("sd", 0, { foreground: "#ffffff", background: "#d32f2f" }), label("e", 6)],
    },
  ]);
  const drawn = () =>
    [...editor.view.contentDOM.querySelectorAll<HTMLElement>("[data-label]")].map((el) => [
      el.dataset.label,
      el.textContent,
    ]);
  // The emoji carries "sd", "t" carries "a", and the line end gets an empty span.
  await vi.waitFor(() =>
    expect(drawn()).toEqual([
      ["sd", "😀"],
      ["a", "t"],
      ["e", ""],
    ]),
  );
  const colored = editor.view.contentDOM.querySelector<HTMLElement>('[data-label="sd"]')!;
  expect(colored.style.getPropertyValue("--label-bg")).toBe("#d32f2f");
  expect(editor.view.contentDOM.textContent).toBe("😀text");
  // An edit before a label moves it with its character.
  editor.view.dispatch({ changes: { from: 0, insert: "xy" } });
  await vi.waitFor(() =>
    expect(drawn()).toEqual([
      ["sd", "😀"],
      ["a", "t"],
      ["e", ""],
    ]),
  );
  // A label covers the whole grapheme: an emoji sequence, a letter with its accent.
  editor.view.dispatch({ changes: { from: 0, to: editor.view.state.doc.length, insert: "👩‍💻e\u0301x" } });
  setPluginDecorations("test", [{ ...set(), items: [label("a", 0), label("b", 5)] }]);
  await vi.waitFor(() =>
    expect(drawn()).toEqual([
      ["a", "👩‍💻"],
      ["b", "e\u0301"],
    ]),
  );
  // Deleting a labelled character drops its label; Enter at a line end keeps that label on its line.
  editor.view.dispatch({ changes: { from: 0, to: editor.view.state.doc.length, insert: "ab" } });
  setPluginDecorations("test", [{ ...set(), items: [label("a", 0), label("e", 2)] }]);
  await vi.waitFor(() =>
    expect(drawn()).toEqual([
      ["a", "a"],
      ["e", ""],
    ]),
  );
  editor.view.dispatch({ changes: { from: 0, to: 1 } });
  editor.view.dispatch({ changes: { from: 1, insert: "\n" } });
  await vi.waitFor(() => expect(drawn()).toEqual([["e", ""]]));
  expect(
    editor.view.state.doc.lineAt(editor.view.posAtDOM(editor.view.contentDOM.querySelector("[data-label]")!)).number,
  ).toBe(1);
  // A position inside a surrogate pair marks the whole emoji.
  editor.view.dispatch({ changes: { from: 0, to: editor.view.state.doc.length, insert: "😀x" } });
  setPluginDecorations("test", [{ ...set(), items: [label("a", 1)] }]);
  await vi.waitFor(() => expect(drawn()).toEqual([["a", "😀"]]));
  setPluginDecorations("test", []);
  await vi.waitFor(() => expect(drawn()).toEqual([]));
});

it("applies typography overrides to marks, after labels, and inline labels", async () => {
  const at = (col: number) => ({ line: 0, col });
  const full = { family: "editor" as const, sizePercent: 150, weight: "bold" as const, style: "italic" as const };
  const styled = {
    range,
    style: "highlight",
    hover: null,
    after: " + note",
    markdownHover: null,
    colors: null,
    font: full,
  };
  setPluginDecorations("test", [{ ...set(), items: [styled] }]);
  const styleText = (el: Element | null | undefined) => el?.getAttribute("style") ?? "";
  const mark = [...editor.view.contentDOM.querySelectorAll<HTMLElement>("span")].find((el) => el.textContent === "te");
  expect(styleText(mark)).toContain("font-family: var(--openidea-editor-font, var(--font-mono))");
  expect(styleText(mark)).toContain("font-size: 150%");
  expect(styleText(mark)).toContain("font-weight: 700");
  expect(styleText(mark)).toContain("font-style: italic");
  const after = editor.view.dom.querySelector(".cm-plugin-after")?.firstElementChild;
  expect(styleText(after)).toContain("font-size: 150%");
  expect(styleText(after)).toContain("font-weight: 700");

  // A partial override only sets its own dimension, and an empty style is kept when font is set.
  setPluginDecorations("test", [
    {
      ...set(),
      items: [
        {
          range,
          style: "",
          hover: null,
          after: null,
          markdownHover: null,
          colors: null,
          font: { weight: "semibold" as const },
        },
        {
          range: { start: at(0), end: at(0) },
          style: "",
          hover: null,
          after: null,
          markdownHover: null,
          colors: null,
          label: "L",
          font: { family: "ui" as const, sizePercent: 80, weight: "medium" as const, style: "normal" as const },
        },
      ],
    },
  ]);
  await vi.waitFor(() =>
    expect(
      [...editor.view.contentDOM.querySelectorAll<HTMLElement>("span")].some((el) => el.textContent === "te"),
    ).toBe(true),
  );
  const partial = [...editor.view.contentDOM.querySelectorAll<HTMLElement>("span")].find(
    (el) => el.textContent === "te",
  );
  expect(styleText(partial)).toContain("font-weight: 600");
  expect(styleText(partial)).not.toContain("font-family");
  expect(styleText(partial)).not.toContain("font-size");
  const label = editor.view.contentDOM.querySelector<HTMLElement>('[data-label="L"]')!;
  expect(label.style.getPropertyValue("--label-font-family")).toBe("var(--font-ui)");
  expect(label.style.getPropertyValue("--label-font-size")).toBe("80%");
  expect(label.style.getPropertyValue("--label-font-weight")).toBe("500");
  expect(label.style.getPropertyValue("--label-font-style")).toBe("normal");

  // Invalid or unknown font values are dropped defensively rather than injected.
  setPluginDecorations("test", [
    {
      ...set(),
      items: [
        {
          range,
          style: "",
          hover: null,
          after: null,
          markdownHover: null,
          colors: null,
          font: { family: "serif" as never, sizePercent: 20, weight: "heavy" as never, style: "oblique" as never },
        },
      ],
    },
  ]);
  await vi.waitFor(() =>
    expect(
      [...editor.view.contentDOM.querySelectorAll<HTMLElement>("span")].some((el) => el.textContent === "te"),
    ).toBe(false),
  );
  setPluginDecorations("test", []);
});

it("draws a label that would cross the text's right edge leftwards from its character", async () => {
  const label = (text: string, col: number) => ({
    range: { start: { line: 0, col }, end: { line: 0, col } },
    style: "",
    hover: null,
    after: null,
    markdownHover: null,
    colors: null,
    label: text,
  });
  // jsdom has no layout: a 100px wide text area with 10px characters, the long label's character at `edge`.
  let edge = 60;
  const view = editor.view;
  Object.defineProperty(view, "defaultCharacterWidth", { configurable: true, get: () => 10 });
  Object.defineProperty(view, "scaleX", { configurable: true, get: () => 1 });
  Object.defineProperty(view.contentDOM, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ left: 0, right: 100, top: 0, bottom: 20, width: 100, height: 20 }),
  });
  const styles = vi
    .spyOn(window, "getComputedStyle")
    .mockImplementation(() => ({ width: "auto", getPropertyValue: () => "" }) as unknown as CSSStyleDeclaration);
  const boxes = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const left = this.dataset.label === "abcdefgh" ? edge : 0;
    return { left, right: left + 10, top: 0, bottom: 20, width: 10, height: 20, x: left, y: 0 } as DOMRect;
  });
  const flipped = () =>
    [...view.contentDOM.querySelectorAll<HTMLElement>("[data-label]")]
      .filter((el) => el.className.includes("labelFlip"))
      .map((el) => el.dataset.label);
  try {
    setPluginDecorations("test", [{ ...set(), items: [label("ab", 0), label("abcdefgh", 2)] }]);
    await vi.waitFor(() => expect(flipped()).toEqual(["abcdefgh"]));
    // Something else moves the character (an inlay hint before it, say) without editing the text.
    edge = 20;
    view.dispatch({ effects: StateEffect.define<null>().of(null) });
    await vi.waitFor(() => expect(flipped()).toEqual([]));
    edge = 60;
    view.dispatch({ changes: { from: 0, insert: "x" } });
    await vi.waitFor(() => expect(flipped()).toEqual(["abcdefgh"]));
    setPluginDecorations("test", []);
    await vi.waitFor(() => expect(view.contentDOM.querySelectorAll("[data-label]").length).toBe(0));
  } finally {
    styles.mockRestore();
    boxes.mockRestore();
  }
});

it.each(["initial hover", "warm initial hover", "live refresh"])(
  "blocks automatic plugin Markdown resources on %s",
  async (phase) => {
    // jsdom has resource loading disabled; these addresses must never be requested.
    const markdown = [
      "**safe text** [safe link](https://docs.example.invalid/guide)",
      '<a href="https://docs.example.invalid/raw">raw safe link</a>',
      "[source](file:///p/a.txt#L1) [library](jdt://contents/a.class)",
      "`![literal](https://code.example.invalid/inline)`",
      '```text\n<img src="https://code.example.invalid/fenced">\n```',
      "![preview](https://assets.example.invalid/markdown)",
      "![relative](/plugin-resource)",
      '<img src="//assets.example.invalid/raw" srcset="https://assets.example.invalid/2x 2x" onerror="alert(1)">',
      '<picture><source srcset="https://assets.example.invalid/source 1x"><img src="https://assets.example.invalid/fallback"></picture>',
      '<video autoplay src="https://assets.example.invalid/video" poster="https://assets.example.invalid/poster"><source src="https://assets.example.invalid/media"><track src="https://assets.example.invalid/track"></video>',
      '<audio autoplay src="https://assets.example.invalid/audio"></audio>',
      '<input type="image" src="https://assets.example.invalid/input">',
      '<table background="https://assets.example.invalid/background"><tr><td>safe table</td></tr></table>',
      '<svg><image href="https://assets.example.invalid/svg"></image></svg>',
      '<math><mtext><img src="https://assets.example.invalid/math"></mtext></math>',
      '<iframe src="https://assets.example.invalid/frame"></iframe>',
      '<object data="https://assets.example.invalid/object"><embed src="https://assets.example.invalid/embed"></object>',
      '<link rel="stylesheet" href="https://assets.example.invalid/style">',
      '<div style="background:url(https://assets.example.invalid/css)">safe raw text</div>',
    ].join("\n\n");
    const item = (markdownHover: string) => ({
      ...set(),
      items: [{ range, style: "highlight", hover: null, after: " + model", markdownHover }],
    });
    if (phase === "warm initial hover") await loadMarkdown();
    setPluginDecorations("test", [item(phase === "live refresh" ? "loading conversation" : markdown)]);
    vi.useFakeTimers();
    try {
      const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
      label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
      await vi.advanceTimersByTimeAsync(400);
    } finally {
      vi.useRealTimers();
    }
    const card = document.querySelector(".cm-tooltip .cm-lsp-hover")!;
    expect(card).not.toBeNull();
    // The first hover exercises the lazy parser; subsequent cases use the loaded parser.
    await loadMarkdown();
    if (phase === "live refresh") {
      expect(card.textContent).toContain("loading conversation");
      setPluginDecorations("test", [item(markdown)]);
      expect(document.querySelector(".cm-tooltip .cm-lsp-hover")).toBe(card);
    }
    await vi.waitFor(() => expect(card.querySelector("strong")?.textContent).toBe("safe text"));
    expect([...card.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "https://docs.example.invalid/guide",
      "https://docs.example.invalid/raw",
      "file:///p/a.txt#L1",
      "jdt://contents/a.class",
    ]);
    expect(card.querySelector("pre > code")?.textContent).toBe('<img src="https://code.example.invalid/fenced">');
    expect(card.textContent).toContain("![literal](https://code.example.invalid/inline)");
    expect(card.textContent).toContain("safe raw text");
    expect(card.querySelector("td")?.textContent).toBe("safe table");
    expect([
      ...card.querySelectorAll(
        "img, picture, source, video, audio, track, iframe, object, embed, link, style, svg, math, [src], [srcset], [poster], [background], [srcdoc], [style], [onerror]",
      ),
    ]).toEqual([]);
  },
);

it("reports a failed Markdown load without retrying or inserting plugin resources", async () => {
  await loadMarkdown();
  const failure = new Error("Markdown chunk unavailable");
  const loader = vi.spyOn(await import("@/editor/lsp/markdown"), "loadMarkdown").mockRejectedValueOnce(failure);
  const logger = vi.spyOn(await import("@/platform/errorLog"), "logError").mockImplementation(() => {});
  try {
    setPluginDecorations("test", [
      {
        ...set(),
        items: [
          {
            range,
            style: "highlight",
            hover: null,
            after: " + model",
            markdownHover: "**safe text** ![remote](https://assets.example.invalid/image)",
          },
        ],
      },
    ]);
    vi.useFakeTimers();
    const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
    label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
    await vi.advanceTimersByTimeAsync(400);
    expect(logger).toHaveBeenCalledExactlyOnceWith("cannot render plugin Markdown", failure);
    expect(loader).toHaveBeenCalledTimes(1);
    const card = document.querySelector(".cm-tooltip .cm-lsp-hover")!;
    expect(card.textContent).toContain("safe text");
    expect(card.querySelector("img, [src], [srcset]")).toBeNull();
  } finally {
    vi.useRealTimers();
    loader.mockRestore();
    logger.mockRestore();
  }
});

it("strips external images in shared documentation Markdown by default", async () => {
  await loadMarkdown();
  const dom = renderMarkup({ kind: "markdown", value: "![docs](https://docs.example.invalid/image)" });
  expect(dom.querySelector("img")).toBeNull();
});

it("renders a Markdown hover card instead of the native tooltip", async () => {
  setPluginDecorations("test", [
    {
      ...set(),
      items: [
        {
          range,
          style: "highlight",
          hover: "plain tooltip",
          after: " + model",
          markdownHover: "**model** card",
        },
      ],
    },
  ]);
  const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
  expect(label.getAttribute("title")).toBeNull();
  expect(editor.view.dom.querySelector('[title="plain tooltip"]')).toBeNull();

  vi.useFakeTimers();
  label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
  await vi.advanceTimersByTimeAsync(400);
  const card = document.querySelector(".cm-tooltip .cm-lsp-hover");
  expect(card?.textContent).toContain("model");
  expect(card?.querySelector('[role="region"]')?.getAttribute("aria-label")).toBe("Hover card");
  vi.useRealTimers();
});

it("keeps the Markdown hover after the caret moves", async () => {
  setPluginDecorations("test", [
    {
      ...set(),
      items: [{ range, style: "highlight", hover: null, after: " + model", markdownHover: "**model** card" }],
    },
  ]);
  // A click or arrow key is an ordinary selection transaction.
  editor.view.dispatch({ selection: { anchor: 0 } });

  vi.useFakeTimers();
  const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
  label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
  await vi.advanceTimersByTimeAsync(400);
  expect(document.querySelector(".cm-tooltip .cm-lsp-hover")?.textContent).toContain("model");
  vi.useRealTimers();
});

it("keeps the Markdown hover after an edit shifts the label", async () => {
  setPluginDecorations("test", [
    {
      ...set(),
      items: [{ range, style: "highlight", hover: null, after: " + model", markdownHover: "**model** card" }],
    },
  ]);
  editor.view.dispatch({ changes: { from: 0, insert: "xy" } });

  vi.useFakeTimers();
  const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
  label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
  await vi.advanceTimersByTimeAsync(400);
  expect(document.querySelector(".cm-tooltip .cm-lsp-hover")?.textContent).toContain("model");
  vi.useRealTimers();
});

it("keeps a line-end label on its line across Enter, and stretches with its own line", () => {
  const message = () => editor.view.dom.querySelector(".cm-plugin-after")!;
  setPluginDecorations("test", [
    {
      ...set(),
      items: [{ range, style: "highlight", hover: null, after: " + model", markdownHover: "**model** card" }],
    },
  ]);
  expect(editor.view.posAtDOM(message())).toBe(editor.view.state.doc.line(1).to);

  // Enter at the line's end: the label annotates the old line, so it must not walk into the one
  // Enter creates (the lens used to follow every Enter pressed at the end of its line).
  editor.view.dispatch({ changes: { from: editor.view.state.doc.length, insert: "\nnew" } });
  expect(editor.view.state.doc.lines).toBe(2);
  expect(editor.view.posAtDOM(message())).toBe(editor.view.state.doc.line(1).to);

  // Splitting the annotated range moves the label with its text below the break.
  editor.view.dispatch({ changes: { from: 3, insert: "\n" } });
  expect(editor.view.posAtDOM(message())).toBe(editor.view.state.doc.line(2).to);

  // Typing at that line's end keeps the label glued to the line's new end.
  editor.view.dispatch({ changes: { from: editor.view.state.doc.line(2).to, insert: "s" } });
  expect(editor.view.posAtDOM(message())).toBe(editor.view.state.doc.line(2).to);
});

it("keeps the label of an empty range when typing at its position", () => {
  const end = { line: 0, col: 6 };
  setPluginDecorations("test", [
    {
      ...set(),
      items: [{ range: { start: end, end }, style: "highlight", hover: null, after: " lens", markdownHover: null }],
    },
  ]);
  editor.view.dispatch({ changes: { from: 6, insert: "s" } });
  const label = editor.view.dom.querySelector(".cm-plugin-after");
  expect(label?.textContent).toBe(" lens");
  expect(editor.view.posAtDOM(label!)).toBe(editor.view.state.doc.line(1).to);
});

it("updates an open hover card when the plugin loads the conversation", async () => {
  const item = (markdownHover: string) => ({
    ...set(),
    items: [{ range, style: "highlight", hover: null, after: " + model", markdownHover }],
  });
  setPluginDecorations("test", [item("**model** is loading…")]);
  vi.useFakeTimers();
  const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
  label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
  await vi.advanceTimersByTimeAsync(400);
  const card = document.querySelector(".cm-tooltip .cm-lsp-hover")!;
  expect(card.textContent).toContain("loading");

  // Hydration finishes while the card is open; the same card shows it.
  setPluginDecorations("test", [item("the real conversation")]);
  expect(card.textContent).toContain("the real conversation");
  vi.useRealTimers();
});

it("filters tree badges by project root but not editor annotations, and drops unknown styles", () => {
  // Editor annotations follow the file: a set from another root still renders where the file is open.
  setPluginDecorations("test", [set("/other")]);
  expect(editor.view.dom.textContent).toContain("<plain>");
  const unknown = set();
  unknown.items[0]!.style = "unknown";
  setPluginDecorations("test", [unknown]);
  expect(editor.view.dom.textContent).not.toContain("<plain>");
  // Tree badges are per root.
  const tree = { ...set("/other"), tree: true, items: [], file: { style: "modified", badge: "M", tooltip: "changed" } };
  setPluginDecorations("test", [tree]);
  expect(getFileDecoration("/p/a.txt")?.badge).toBeUndefined();
  setPluginDecorations("test", [{ ...tree, root: "/p" }]);
  expect(getFileDecoration("/p/a.txt")?.badge).toBe("M");
  setPluginDecorations("test", []);
  expect(getFileDecoration("/p/a.txt")?.badge).toBeUndefined();
});

it("paints a styled item's own colors, with or without a palette style", () => {
  const styled = set();
  styled.items = [
    { ...styled.items[0]!, style: "", hover: "own", colors: { foreground: "#1a1a1a", background: "#ffeb3b80" } },
    {
      ...styled.items[0]!,
      range: { start: { line: 0, col: 4 }, end: { line: 0, col: 6 } },
      hover: "palette",
      after: null,
      colors: { foreground: null, background: "#00e5ff" },
    },
  ];
  setPluginDecorations("test", [styled]);
  const own = editor.view.dom.querySelector<HTMLElement>('[title="own"]');
  expect(own?.textContent).toBe("te");
  expect(own?.style.color).toBe("rgb(26, 26, 26)");
  expect(own?.style.backgroundColor).toBe("rgba(255, 235, 59, 0.5)");
  // The line-end label takes the foreground only; the fill belongs to the code.
  const label = editor.view.dom.querySelector<HTMLElement>(".cm-plugin-after")?.firstElementChild as HTMLElement;
  expect(label.textContent).toBe("<plain>");
  expect(label.style.color).toBe("rgb(26, 26, 26)");
  expect(label.style.backgroundColor).toBe("");
  const palette = editor.view.dom.querySelector<HTMLElement>('[title="palette"]');
  expect(palette?.className).not.toBe("");
  expect(palette?.style.backgroundColor).toBe("rgb(0, 229, 255)");
  // An empty style without usable colors renders nothing, and colors never reach the style unchecked.
  styled.items = [{ ...styled.items[0]!, colors: { foreground: "red; display: none", background: null } }];
  setPluginDecorations("test", [styled]);
  expect(editor.view.dom.textContent).not.toContain("<plain>");
});

it("shows a tree note after the name without colouring the file", () => {
  const note = {
    ...set(),
    tree: true,
    items: [],
    file: { style: "", badge: null, tooltip: "why", note: "entry point" },
  };
  setPluginDecorations("test", [note]);
  expect(getFileDecoration("/p/a.txt")).toMatchObject({ suffix: [{ text: "entry point" }], tooltip: "why" });
  expect(getFileDecoration("/p/a.txt")?.color).toBeUndefined();
  setPluginDecorations("test", []);
});

it("resolves dynamic file and folder icons declared by the plugin", () => {
  const unregister = registerExternalIcons([
    ["ext:fileIcon/test/helm-template", '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#39989F"/></svg>'],
    ["ext:fileIcon/test/helm-dir", '<svg viewBox="0 0 16 16"><rect width="16" height="16" fill="#39989F"/></svg>'],
  ]);
  try {
    setPluginDecorations("test", [
      {
        root: "/p",
        path: "/p/chart",
        setId: "icons",
        tree: true,
        items: [],
        file: { style: "", badge: null, tooltip: "Helm chart", icon: "helm-dir" },
      },
      {
        root: "/p",
        path: "/p/chart/templates/stage.yaml",
        setId: "icons",
        tree: true,
        items: [],
        file: { style: "", badge: null, tooltip: "Helm template", icon: "helm-template" },
      },
    ]);
    expect(themedFolderIconName("chart", false, false, "/p/chart")).toBe("ext:fileIcon/test/helm-dir");
    expect(fileIconName("stage.yaml", "/p/chart/templates/stage.yaml")).toBe("ext:fileIcon/test/helm-template");
    expect(getFileDecoration("/p/chart")?.tooltip).toBe("Helm chart");
    setPluginDecorations("test", []);
    expect(themedFolderIconName("chart", false, false, "/p/chart")).toBeNull();
    expect(fileIconName("stage.yaml", "/p/chart/templates/stage.yaml")).toBe("file-yaml");
  } finally {
    unregister();
  }
});

it("selects UTF-16 ranges and reveals without changing text", () => {
  handleRuntimeEvent({
    type: "editorRanges",
    path: ctx.path,
    ranges: [range],
    reveal: false,
  });
  expect(editor.view.state.selection.main.from).toBe(2);
  expect(editor.view.state.selection.main.to).toBe(4);
  handleRuntimeEvent({
    type: "editorRanges",
    path: ctx.path,
    ranges: [range],
    reveal: true,
  });
  expect(editor.view.state.doc.toString()).toBe("😀text");
  handleRuntimeEvent({
    type: "editorRanges",
    path: "/other/a.txt",
    ranges: [{ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } }],
    reveal: false,
  });
  expect(editor.view.state.selection.main.from).toBe(2);
});

it("describes ide.commands explicitly in consent", () => {
  const description = capabilityDescription({
    id: "ide.commands",
    description: "",
    optional: false,
    granted: false,
    risk: "high",
  });
  expect(description).toContain("including running programs, committing and pushing");
});

async function openResizeHover(markdown = "**model** conversation") {
  setPluginDecorations("test", [
    { ...set(), items: [{ range, style: "highlight", hover: null, after: " + model", markdownHover: markdown }] },
  ]);
  vi.useFakeTimers();
  try {
    const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
    label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
    await vi.advanceTimersByTimeAsync(400);
  } finally {
    vi.useRealTimers();
  }
  const card = document.querySelector<HTMLElement>(".cm-tooltip .cm-lsp-hover")!;
  expect(card).not.toBeNull();
  vi.spyOn(card, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 400, 240));
  vi.spyOn(card.closest(".cm-tooltip")!, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 400, 240));
  return card;
}

function resizePointer(target: EventTarget, type: string, x: number, y: number, buttons = 1) {
  const event = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, button: 0, buttons });
  Object.defineProperty(event, "pointerId", { value: 1 });
  target.dispatchEvent(event);
}

it.each([
  ["n", 0, -60, 400, 300, "Resize hover card from the top"],
  ["e", 80, 0, 480, 240, "Resize hover card from the right"],
  ["s", 0, 60, 400, 300, "Resize hover card from the bottom"],
  ["w", -80, 0, 480, 240, "Resize hover card from the left"],
  ["se", 80, 60, 480, 300, "Resize hover card from the corner"],
] as const)("resizes the hover card by its %s edge", async (edge, dx, dy, width, height, label) => {
  const card = await openResizeHover();
  const handle = card.querySelector<HTMLButtonElement>(`button[data-edge="${edge}"]`);
  expect(handle).not.toBeNull();
  expect(handle!.getAttribute("aria-label")).toBe(label);
  resizePointer(handle!, "pointerdown", 300, 220);
  resizePointer(window, "pointermove", 300 + dx, 220 + dy);
  expect(card.style.width).toBe(`${width}px`);
  expect(card.style.height).toBe(`${height}px`);
  resizePointer(window, "pointerup", 300 + dx, 220 + dy, 0);
  expect(!!document.querySelector("[data-drag-cursor-surface]")).toBe(false);
});

it("anchors a long-line conversation to its model label and follows its rendered position", async () => {
  const code = "x".repeat(1000);
  editor.view.dispatch({ changes: { from: 0, to: editor.view.state.doc.length, insert: code } });
  const longRange = { start: { line: 0, col: 0 }, end: { line: 0, col: code.length } };
  setPluginDecorations("test", [
    {
      ...set(),
      items: [{ range: longRange, style: "highlight", hover: null, after: " + model", markdownHover: "conversation" }],
    },
  ]);
  const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
  const labelRect = vi.spyOn(label, "getBoundingClientRect").mockReturnValue(new DOMRect(800, 300, 150, 20));
  vi.spyOn(editor.view, "coordsAtPos").mockReturnValue(new DOMRect(20, 300, 1, 20));
  vi.useFakeTimers();
  try {
    label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 850, clientY: 310 }));
    await vi.advanceTimersByTimeAsync(400);
    const tooltip = editor.view.state.facet(showTooltip)[0]!;
    const rendered = getTooltip(editor.view, tooltip)!;
    expect(rendered.getCoords!(tooltip.pos).left).toBe(800);
    expect(rendered.getCoords!(tooltip.pos).top).toBe(300);
    labelRect.mockReturnValue(new DOMRect(500, 340, 150, 20));
    expect(rendered.getCoords!(tooltip.pos).left).toBe(500);
    expect(rendered.getCoords!(tooltip.pos).top).toBe(340);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a body-hosted conversation open while crossing from its label, then dismisses outside", async () => {
  editor.view.dispatch({ effects: StateEffect.appendConfig.of(tooltips({ parent: document.body })) });
  const card = await openResizeHover("conversation message\n\n".repeat(40));
  const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
  vi.spyOn(label, "getBoundingClientRect").mockReturnValue(new DOMRect(400, 380, 100, 20));
  expect(editor.view.dom.contains(card)).toBe(false);
  editor.view.dom.dispatchEvent(
    new MouseEvent("mouseleave", { relatedTarget: document.body, clientX: 450, clientY: 370 }),
  );
  expect(card.isConnected).toBe(true);
  document.body.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 450, clientY: 355 }));
  expect(card.isConnected).toBe(true);
  card.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 450, clientY: 320 }));
  const handle = card.querySelector<HTMLButtonElement>('button[data-edge="se"]')!;
  resizePointer(handle, "pointerdown", 490, 330);
  resizePointer(window, "pointermove", 570, 390);
  resizePointer(window, "pointerup", 570, 390, 0);
  expect(card.isConnected).toBe(true);
  expect(card.style.width).toBe("480px");
  expect(card.style.height).toBe("300px");
  expect(card.textContent).toContain("conversation message");
  document.body.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 10, clientY: 10 }));
  expect(card.isConnected).toBe(false);
});

it("keeps a hydrated conversation anchored to the replacement model label", async () => {
  const card = await openResizeHover("loading conversation");
  const handle = card.querySelector<HTMLButtonElement>('button[data-edge="e"]')!;
  resizePointer(handle, "pointerdown", 490, 220);
  resizePointer(window, "pointermove", 570, 220);
  resizePointer(window, "pointerup", 570, 220, 0);
  setPluginDecorations("test", [
    {
      ...set(),
      items: [
        { range, style: "highlight", hover: null, after: " + model", markdownHover: "the hydrated conversation" },
      ],
    },
  ]);
  const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
  vi.spyOn(label, "getBoundingClientRect").mockReturnValue(new DOMRect(620, 380, 100, 20));
  const tooltip = editor.view.state.facet(showTooltip)[0]!;
  expect(getTooltip(editor.view, tooltip)!.getCoords!(tooltip.pos).left).toBe(620);
  expect(document.querySelector(".cm-tooltip .cm-lsp-hover")).toBe(card);
  expect(card.textContent).toContain("the hydrated conversation");
  expect(card.style.width).toBe("480px");
});

it.each(["Escape", "outside pointer", "window blur", "window leave", "editor destruction"])(
  "cleans up an interactive conversation on %s",
  async (action) => {
    const card = await openResizeHover();
    const handle = card.querySelector<HTMLButtonElement>('button[data-edge="e"]')!;
    resizePointer(handle, "pointerdown", 490, 220);
    resizePointer(window, "pointermove", 570, 220);
    expect(!!document.querySelector("[data-drag-cursor-surface]")).toBe(true);
    if (action === "Escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    else if (action === "outside pointer") resizePointer(document.body, "pointerdown", 10, 10);
    else if (action === "window blur") window.dispatchEvent(new Event("blur"));
    else if (action === "window leave")
      document.documentElement.dispatchEvent(new MouseEvent("mouseleave", { relatedTarget: null }));
    else editor.view.destroy();
    expect(card.isConnected).toBe(false);
    expect(!!document.querySelector("[data-drag-cursor-surface]")).toBe(false);
    resizePointer(window, "pointermove", 800, 220);
    expect(card.style.width).toBe("480px");
  },
);

it("dismisses only the plugin conversation, not another provider's hover", async () => {
  const other = hoverTooltip(() => ({
    pos: 0,
    create: () => {
      const dom = document.createElement("div");
      dom.textContent = "other provider";
      return { dom };
    },
  }));
  editor.view.dispatch({ effects: StateEffect.appendConfig.of(other) });
  const card = await openResizeHover();
  activateHover(editor.view, 0, 1, { tooltip: other });
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(card.isConnected).toBe(false);
  expect(document.body.textContent).toContain("other provider");
  expect(editor.view.state.field(other.active)).toHaveLength(1);
});

it("opens the configured commit detail URL when the conversation SHA is clicked", async () => {
  const sha = "2b03ef6774cfb016dcf8c48f849c0684d8908c6a";
  const url = `https://tenant.example.invalid/gitai/admin/repos/commit?repo=https%3A%2F%2Fgithub.com%2Fl0ng-ai%2Fopenidea&sha=${sha}`;
  await loadMarkdown();
  const card = await openResizeHover(`[${sha.slice(0, 8)}](${url})`);
  const link = card.querySelector("a")!;
  expect(link.getAttribute("href")).toBe(url);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    link.click();
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith(url));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("does not run plugin commands for file-fragment links in a hover card", async () => {
  // The withdrawn `#openidea-file` contract must stay inert: fragments never dispatch commands.
  const info: PluginInfo = {
    ...(await createMemoryPluginsBackend().list()).plugins[0]!,
    id: "test",
    enabled: true,
    hasCode: true,
    status: "active",
    activation: ["on-command:open-decoration-file"],
    capabilities: [{ id: "project.read", granted: true, optional: false, risk: "low", description: "Read project" }],
  };
  usePlugins.setState({ plugins: [info], ui: [] });
  setPluginsBackend(tauriPluginsBackend);
  const run = vi.spyOn(commands, "pluginRunCommand").mockResolvedValue({ status: "ok", data: null });
  openUrl.mockClear();
  const dispose = startPluginDecorations();
  try {
    await loadMarkdown();
    const card = await openResizeHover("[entry](#openidea-file/token-0)");
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    card.querySelector("a")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(run).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    dispose();
    setPluginsBackend(null);
    usePlugins.setState({ plugins: [], ui: [] });
    vi.restoreAllMocks();
  }
});

// --- API 1.21 hover-card actions ---

const cardAction = (overrides: Partial<CardAction> = {}): CardAction => ({
  icon: null,
  label: "Open",
  tooltip: "Open the decoration",
  command: "open-decoration",
  argument: "token-0",
  ...overrides,
});

async function openActionHover(actions: CardAction[], markdown = "**model** conversation") {
  setPluginDecorations("test", [
    {
      ...set(),
      items: [{ range, style: "highlight", hover: null, after: " + model", markdownHover: markdown, actions }],
    },
  ]);
  vi.useFakeTimers();
  try {
    const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
    label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
    await vi.advanceTimersByTimeAsync(400);
  } finally {
    vi.useRealTimers();
  }
  const card = document.querySelector<HTMLElement>(".cm-tooltip .cm-lsp-hover")!;
  expect(card).not.toBeNull();
  return card;
}

/** Open a card whose plugin has the declared command registered, the way Find Action sees it. */
async function openCardWithCommand(actions: CardAction[]) {
  const info: PluginInfo = {
    ...(await createMemoryPluginsBackend().list()).plugins[0]!,
    id: "test",
    enabled: true,
    hasCode: true,
    status: "active",
    activation: [],
    capabilities: [],
  };
  const ui = [
    {
      pluginId: "test",
      point: "commands",
      key: "open-decoration",
      decl: { id: "open-decoration", title: "Open decoration" },
    },
  ];
  usePlugins.setState({ plugins: [info], ui });
  const undefine = defineCoreUiPoints();
  syncUiContributions(ui, [info]);
  setPluginsBackend(tauriPluginsBackend);
  const run = vi.spyOn(commands, "pluginRunCommand").mockResolvedValue({ status: "ok", data: null });
  const card = await openActionHover(actions);
  const cleanup = () => {
    syncUiContributions([], []);
    undefine();
    setPluginsBackend(null);
    usePlugins.setState({ plugins: [], ui: [] });
    vi.restoreAllMocks();
  };
  return { card, run, cleanup };
}

it("renders a card's actions as a row of focusable buttons above the Markdown", async () => {
  const card = await openActionHover([
    cardAction(),
    cardAction({ icon: "run", label: "Run", tooltip: null, command: "run-decoration", argument: null }),
  ]);
  const buttons = [...card.querySelectorAll<HTMLButtonElement>("button.cm-plugin-card-action")];
  expect(buttons).toHaveLength(2);
  const [open, run] = buttons;
  expect(open!.type).toBe("button");
  expect(open!.tabIndex).toBe(0);
  expect(open!.textContent).toBe("Open");
  expect(open!.title).toBe("Open the decoration");
  expect(open!.getAttribute("aria-label")).toBe("Open");
  // An icon action draws the inline SVG; its label remains the accessible name.
  expect(run!.querySelector("svg")).not.toBeNull();
  expect(run!.title).toBe("Run");
  expect(run!.getAttribute("aria-label")).toBe("Run");
  // The row sits inside the card region, above the plugin's Markdown.
  const region = card.querySelector('[role="region"]')!;
  const row = open!.parentElement!;
  expect(region.firstElementChild).toBe(row);
  expect(row.nextElementSibling?.classList.contains("cm-lsp-markdown")).toBe(true);
});

it("resolves a card action's declared manifest SVG path through the plugin icon registry", async () => {
  setPluginsBackend({
    ...createMemoryPluginsBackend(),
    assets: async () => [
      ["markerIcon/x/light", '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'] as [string, string],
    ],
  });
  const off = projectMarkerIcon("test", { id: "x", icon: "icons/x.svg" });
  try {
    const card = await openActionHover([cardAction({ icon: "icons/x.svg" })]);
    const button = card.querySelector<HTMLButtonElement>("button.cm-plugin-card-action");
    expect(button).not.toBeNull();
    await vi.waitFor(() =>
      expect(button!.querySelector("svg")?.getAttribute("data-icon")).toMatch(/^ext:pluginIcon\/test\//),
    );
  } finally {
    off();
    setPluginsBackend(null);
  }
});

it("runs the declared plugin command with its argument and closes the card", async () => {
  const { card, run, cleanup } = await openCardWithCommand([cardAction()]);
  try {
    const button = card.querySelector<HTMLButtonElement>("button.cm-plugin-card-action");
    expect(button).not.toBeNull();
    button!.click();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]!.slice(0, 3)).toEqual(["test", "open-decoration", "token-0"]);
    expect(card.isConnected).toBe(false);
  } finally {
    cleanup();
  }
});

it("does not run a card action after the document changed", async () => {
  const { card, run, cleanup } = await openCardWithCommand([cardAction()]);
  try {
    const button = card.querySelector<HTMLButtonElement>("button.cm-plugin-card-action");
    expect(button).not.toBeNull();
    editor.view.dispatch({ changes: { from: 0, insert: "x" } });
    button!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(run).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});

it("shows up to four card actions as buttons and no More Actions button", async () => {
  const card = await openActionHover(Array.from({ length: 4 }, (_, i) => cardAction({ label: `A${i}` })));
  const buttons = [...card.querySelectorAll<HTMLButtonElement>("button.cm-plugin-card-action")];
  expect(buttons.map((b) => b.textContent)).toEqual(["A0", "A1", "A2", "A3"]);
  expect(card.querySelector("button.cm-plugin-card-more")).toBeNull();
});

it("puts the actions past the third in a More Actions menu that runs them and closes the card", async () => {
  const actions = Array.from({ length: 8 }, (_, i) =>
    cardAction({ label: `A${i}`, argument: `token-${i}`, icon: i === 5 ? "run" : null }),
  );
  const { card, run, cleanup } = await openCardWithCommand(actions);
  try {
    const buttons = [...card.querySelectorAll<HTMLButtonElement>("button.cm-plugin-card-action")];
    expect(buttons.map((b) => b.textContent)).toEqual(["A0", "A1", "A2"]);
    const more = card.querySelector<HTMLButtonElement>("button.cm-plugin-card-more")!;
    expect(more.parentElement).toBe(buttons[0]!.parentElement);
    expect(more.previousElementSibling).toBe(buttons[2]);
    expect(more.type).toBe("button");
    expect(more.getAttribute("aria-label")).toBe("More Actions");
    expect(more.title).toBe("More Actions");
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(more.querySelector("svg")).not.toBeNull();
    more.click();
    const menu = useContextMenuStore.getState().menu!;
    expect(menu.owner).toBe(more);
    const items = menu.items as Array<{ label: string; icon?: string; run: () => void }>;
    expect(items.map((item) => item.label)).toEqual(["A3", "A4", "A5", "A6", "A7"]);
    expect(items.map((item) => item.icon)).toEqual([undefined, undefined, "run", undefined, undefined]);

    // The menu is drawn outside the card: pointing at it, or Escape in it, keeps the card open.
    more.setAttribute("data-context-menu-open", "");
    const outside = document.createElement("div");
    outside.setAttribute("role", "menu");
    document.body.append(outside);
    outside.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 5000, clientY: 5000 }));
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(card.isConnected).toBe(true);
    outside.remove();

    items[2]!.run();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]!.slice(0, 3)).toEqual(["test", "open-decoration", "token-5"]);
    expect(card.isConnected).toBe(false);
  } finally {
    hideContextMenu();
    cleanup();
  }
});

it("renders a card without actions exactly as before", async () => {
  const card = await openActionHover([]);
  const region = card.querySelector('[role="region"]')!;
  expect(region.querySelector("button")).toBeNull();
  expect(region.firstElementChild?.classList.contains("cm-lsp-markdown")).toBe(true);
  expect(card.textContent).toContain("model");
});

it("activates a focused card action from the keyboard", async () => {
  const { card, run, cleanup } = await openCardWithCommand([cardAction()]);
  try {
    const button = card.querySelector<HTMLButtonElement>("button.cm-plugin-card-action");
    expect(button).not.toBeNull();
    button!.focus();
    expect(document.activeElement).toBe(button);
    // A real button turns Enter/Space into a click; jsdom does not synthesize that click.
    button!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]!.slice(0, 3)).toEqual(["test", "open-decoration", "token-0"]);
    expect(card.isConnected).toBe(false);
  } finally {
    cleanup();
  }
});

it("keeps the action row when the plugin republishes the conversation", async () => {
  const { card, run, cleanup } = await openCardWithCommand([cardAction()]);
  try {
    setPluginDecorations("test", [
      {
        ...set(),
        items: [
          {
            range,
            style: "highlight",
            hover: null,
            after: " + model",
            markdownHover: "the real conversation",
            actions: [cardAction()],
          },
        ],
      },
    ]);
    expect(card.isConnected).toBe(true);
    expect(card.textContent).toContain("the real conversation");
    const button = card.querySelector<HTMLButtonElement>("button.cm-plugin-card-action");
    expect(button).not.toBeNull();
    button!.click();
    expect(run).toHaveBeenCalledTimes(1);
    expect(card.isConnected).toBe(false);
  } finally {
    cleanup();
  }
});

it.each([null, " + model"])(
  "keeps a text-origin conversation open throughout its annotated range (%s)",
  async (after) => {
    const code = "x".repeat(1000);
    editor.view.dispatch({ changes: { from: 0, to: editor.view.state.doc.length, insert: code } });
    const longRange = { start: { line: 0, col: 0 }, end: { line: 0, col: code.length } };
    setPluginDecorations("test", [
      {
        ...set(),
        items: [{ range: longRange, style: "highlight", hover: null, after, markdownHover: "text conversation" }],
      },
    ]);
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos) => new DOMRect(pos, 10, 1, 10));
    vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ x }) => Math.round(x));
    vi.spyOn(editor.view.scrollDOM, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1200, 600));
    const line = editor.view.contentDOM.querySelector(".cm-line")!;
    vi.useFakeTimers();
    try {
      line.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 500, clientY: 15 }));
      await vi.advanceTimersByTimeAsync(400);
    } finally {
      vi.useRealTimers();
    }
    const card = document.querySelector<HTMLElement>(".cm-tooltip .cm-lsp-hover")!;
    expect(card).not.toBeNull();
    vi.spyOn(card.closest(".cm-tooltip")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 30, 400, 100));
    line.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 510, clientY: 15 }));
    expect(card.isConnected).toBe(true);
    line.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1300, clientY: 15 }));
    expect(card.isConnected).toBe(false);
  },
);

it("does not strand a naturally opened second hover after crossing the popup gap", async () => {
  const other = hoverTooltip(() => ({
    pos: 0,
    end: 6,
    create: () => {
      const dom = document.createElement("div");
      dom.textContent = "natural provider";
      return { dom };
    },
  }));
  editor.view.dispatch({ effects: StateEffect.appendConfig.of([other, tooltips({ parent: document.body })]) });
  const card = await openResizeHover();
  const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
  vi.spyOn(label, "getBoundingClientRect").mockReturnValue(new DOMRect(400, 380, 100, 20));
  expect(editor.view.state.field(other.active)).toHaveLength(1);
  editor.view.dom.dispatchEvent(
    new MouseEvent("mouseleave", { relatedTarget: document.body, clientX: 450, clientY: 370 }),
  );
  expect(card.isConnected).toBe(true);
  card.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 450, clientY: 320 }));
  card
    .closest(".cm-tooltip")!
    .dispatchEvent(new MouseEvent("mouseleave", { relatedTarget: document.body, clientX: 10, clientY: 10 }));
  document.body.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 10, clientY: 10 }));
  expect(card.isConnected).toBe(false);
  expect(editor.view.state.field(other.active)).toHaveLength(0);
});

it("uses the rich model label rather than a plain annotation at the same offset", async () => {
  setPluginDecorations("test", [
    {
      ...set(),
      items: [
        { range, style: "highlight", hover: null, after: "plain note", markdownHover: null },
        { range, style: "highlight", hover: null, after: " + model", markdownHover: "conversation" },
      ],
    },
  ]);
  const spans = [...editor.view.dom.querySelectorAll("span")];
  const plain = spans.find((span) => span.textContent === "plain note")!;
  const label = spans.find((span) => span.textContent === " + model")!;
  vi.spyOn(plain, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 300, 100, 20));
  vi.spyOn(label, "getBoundingClientRect").mockReturnValue(new DOMRect(800, 300, 100, 20));
  vi.useFakeTimers();
  try {
    label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 850, clientY: 310 }));
    await vi.advanceTimersByTimeAsync(400);
    const tooltip = editor.view.state.facet(showTooltip)[0]!;
    expect(getTooltip(editor.view, tooltip)!.getCoords!(tooltip.pos).left).toBe(800);
  } finally {
    vi.useRealTimers();
  }
});

it("does not select a conversation when identical model labels make the anchor ambiguous", async () => {
  const item = { range, style: "highlight", hover: null, after: " + model", markdownHover: "first conversation" };
  setPluginDecorations("test", [{ ...set(), items: [item] }]);
  setPluginDecorations("second", [{ ...set(), items: [{ ...item, markdownHover: "second conversation" }] }]);
  vi.useFakeTimers();
  try {
    const label = [...editor.view.dom.querySelectorAll("span")].find((span) => span.textContent === " + model")!;
    label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
    await vi.advanceTimersByTimeAsync(400);
    expect(document.querySelector(".cm-tooltip .cm-lsp-hover")).toBeNull();
  } finally {
    vi.useRealTimers();
    setPluginDecorations("second", []);
  }
});

it("withdraws a removed conversation without hiding another provider", async () => {
  const other = hoverTooltip(() => ({
    pos: 0,
    end: 6,
    create: () => {
      const dom = document.createElement("div");
      dom.textContent = "remaining provider";
      return { dom };
    },
  }));
  editor.view.dispatch({ effects: StateEffect.appendConfig.of(other) });
  const card = await openResizeHover();
  expect(editor.view.state.field(other.active)).toHaveLength(1);
  setPluginDecorations("test", []);
  expect(card.isConnected).toBe(false);
  expect(editor.view.state.field(other.active)).toHaveLength(1);
  expect(document.body.textContent).toContain("remaining provider");
});

it("names the language server of an lsp grant in consent", () => {
  const description = capabilityDescription({
    id: "lsp:phoxite",
    description: "",
    optional: false,
    granted: false,
    risk: "high",
  });
  expect(description).toBe("Send requests to the phoxite language server, which reads and changes the project's files");
});
