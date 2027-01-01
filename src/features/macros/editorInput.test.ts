import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  autocompletion,
  closeCompletion,
  completionStatus,
  currentCompletions,
  startCompletion,
} from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { java } from "@codemirror/lang-java";
import { baseExtensions, contributionExtensions } from "@/editor/core/cm/setup";
import { setOverwrite } from "@/editor/core/cm/overwrite";
import type { EditorDocContext } from "@/editor/api";
import { activate, playMacro } from ".";
import { _reloadMacros, startRecording, stopRecording, useMacros } from "./model";

const editor = vi.hoisted(() => ({ view: null as unknown }));
vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  activeEditor: () => editor,
}));

const ctx = { path: "/p/A.java", language: "java", readOnly: false } as EditorDocContext;
const views: EditorView[] = [];
let dispose: () => void;

/** `|` marks the caret. */
function open(text: string, extra: { extensions?: Extension } = {}): EditorView {
  const at = text.indexOf("|");
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: at },
      extensions: [
        extra.extensions ?? [],
        baseExtensions({
          ctx,
          settings: undefined,
          info: undefined,
          language: java(),
          docLength: text.length,
          contributions: contributionExtensions(ctx),
        }),
      ],
    }),
  });
  views.push(view);
  editor.view = view;
  return view;
}

/** Text the browser reports in one input event. */
function enter(view: EditorView, text: string) {
  const { from, to } = view.state.selection.main;
  const insert = () => view.state.update(view.state.replaceSelection(text), { userEvent: "input.type" });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) view.dispatch(insert());
}

/** Typed characters: a keydown, then the text of each. */
function type(view: EditorView, text: string) {
  for (const ch of text) {
    press(view, ch);
    enter(view, ch);
  }
}

function press(view: EditorView, key: string, init: KeyboardEventInit = {}) {
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
}

const composition = (view: EditorView, type: string, data = "") =>
  view.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));

/** Text composed by an input method: each preedit replaces the one before; the last is committed. */
async function compose(view: EditorView, ...preedits: string[]) {
  composition(view, "compositionstart");
  const { from } = view.state.selection.main;
  let { to } = view.state.selection.main;
  for (const text of preedits) {
    composition(view, "compositionupdate", text);
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
        userEvent: "input.type.compose",
      });
    if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert)))
      view.dispatch(insert());
    to = from + text.length;
  }
  composition(view, "compositionend", preedits.at(-1));
  await Promise.resolve();
}

const content = (view: EditorView) => {
  const { head } = view.state.selection.main;
  const doc = view.state.doc.toString();
  return `${doc.slice(0, head)}|${doc.slice(head)}`;
};

beforeEach(() => {
  localStorage.clear();
  _reloadMacros();
  dispose = activate();
});

afterEach(() => {
  if (useMacros.getState().recording) stopRecording();
  views.splice(0).forEach((v) => v.destroy());
  dispose();
});

describe("recording what the editor handles itself", () => {
  it.each<[string, string, (view: EditorView) => void, string]>([
    ["brackets and quotes it pairs", "|", (v) => type(v, 'call(x["k'), 'call(x["k|"])'],
    [
      "text entered in one piece",
      "|",
      (v) => {
        type(v, "a(");
        enter(v, "foo(");
        type(v, "b");
      },
      "a(foo(b|)",
    ],
    ["closers it steps over", "|", (v) => type(v, 'call(x["k"]);'), 'call(x["k"]);|'],
    [
      "Backspace in an empty pair",
      "|",
      (v) => {
        type(v, "a(");
        press(v, "Backspace");
        type(v, "b");
      },
      "ab|",
    ],
    [
      "Enter and caret keys",
      "x;|",
      (v) => {
        type(v, "y;");
        press(v, "Enter");
        type(v, "zw");
        press(v, "ArrowLeft");
        type(v, "-");
        press(v, "Home");
        type(v, "+");
      },
      "x;y;\n+|z-w",
    ],
    [
      "Enter that continues a comment",
      "/**\n * a|\n */\nclass A {}",
      (v) => {
        press(v, "Enter");
        type(v, "b");
      },
      "/**\n * a\n * b|\n */\nclass A {}",
    ],
  ])("replays %s", async (_, start, act, result) => {
    const recorded = open(start);
    startRecording();
    act(recorded);
    const steps = stopRecording();
    expect(content(recorded)).toBe(result);

    const replayed = open(start);
    await playMacro(steps);
    expect(content(replayed)).toBe(result);
  });

  it("records typing in overwrite mode", () => {
    const view = open("|abc");
    view.dispatch({ effects: setOverwrite.of(true) });
    startRecording();
    type(view, "xy");
    expect(content(view)).toBe("xy|c");
    expect(stopRecording()).toEqual([{ kind: "text", text: "xy" }]);
  });

  it("records a wrapped selection as the typed bracket", () => {
    const view = open("|abc");
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    startRecording();
    type(view, "(");
    expect(view.state.doc.toString()).toBe("(abc)");
    expect(stopRecording()).toEqual([{ kind: "text", text: "(" }]);
  });
});

describe("text composed by an input method", () => {
  const recordedAfter = async (act: () => Promise<void>) => {
    startRecording();
    await act();
    return stopRecording();
  };

  it("records what is committed, not the letters typed on the way", async () => {
    const view = open("x|");
    const steps = await recordedAfter(async () => {
      type(view, "a");
      await compose(view, "n", "ni", "ni h", "你好");
      type(view, "b");
    });
    expect(content(view)).toBe("xa你好b|");
    const replayed = open("x|");
    await playMacro(steps);
    expect(content(replayed)).toBe("xa你好b|");
  });

  it("keeps the order of compositions, keys and text that follow each other at once", async () => {
    const view = open("|");
    const steps = await recordedAfter(async () => {
      await compose(view, "ㅎ", "하", "한");
      await compose(view, "ㄱ", "그", "글");
      // WebKit reports the committing key after the commit.
      press(view, "Enter", { keyCode: 229 });
      press(view, "ArrowLeft");
      type(view, "-");
    });
    expect(steps).toEqual([
      { kind: "text", text: "한글" },
      { kind: "key", key: "ArrowLeft" },
      { kind: "text", text: "-" },
    ]);
    expect(content(view)).toBe("한-|글");
  });

  it("records nothing for a cancelled composition", async () => {
    const view = open("ab|c");
    expect(await recordedAfter(() => compose(view, "n", "ni", ""))).toEqual([]);
    view.dispatch({ selection: { anchor: 0, head: 2 } });
    expect(await recordedAfter(() => compose(view))).toEqual([]);
    expect(view.state.doc.toString()).toBe("abc");
  });

  it("records the text that replaces a selection", async () => {
    const view = open("|abc");
    view.dispatch({ selection: { anchor: 2, head: 0 } });
    expect(await recordedAfter(() => compose(view, "n", "你"))).toEqual([{ kind: "text", text: "你" }]);
    expect(content(view)).toBe("你|c");
  });

  it("records the letters without the spaces an input method shows between syllables", async () => {
    const view = open("|");
    const steps = await recordedAfter(async () => {
      view.contentDOM.addEventListener("compositionupdate", () => press(view, "o", { isComposing: true }), {
        once: true,
      });
      await compose(view, "ni", "ni hao");
    });
    await vi.waitFor(() => expect(content(view)).toBe("nihao|"));
    expect(steps).toEqual([{ kind: "text", text: "nihao", whole: true }]);
  });

  it("records once in overwrite mode", async () => {
    const view = open("|abc");
    view.dispatch({ effects: setOverwrite.of(true) });
    const steps = await recordedAfter(() => compose(view, "n", "ni", "你"));
    expect(steps).toEqual([{ kind: "text", text: "你" }]);
  });

  it("leaves out what is composed in Vim's Normal mode, also when it enters Insert mode", async () => {
    const view = open("|", {
      extensions: EditorView.editorAttributes.of({ "data-openidea-vim": "true" }),
    });
    view.dom.setAttribute("data-vim-mode", "normal");
    const steps = await recordedAfter(async () => {
      await compose(view, "o");
      view.dom.setAttribute("data-vim-mode", "insert");
    });
    expect(steps).toEqual([]);
  });

  it("records a commit that a key or a click follows at once", async () => {
    const view = open("|", { extensions: EditorView.editorAttributes.of({ "data-openidea-vim": "true" }) });
    view.dom.setAttribute("data-vim-mode", "insert");
    const steps = await recordedAfter(async () => {
      await compose(view, "ㅎ", "하", "한글");
      view.dispatch({ selection: { anchor: 1 } });
      view.dom.setAttribute("data-vim-mode", "normal");
    });
    expect(steps).toEqual([{ kind: "text", text: "한글", whole: true }]);
  });

  it("records a closing bracket the editor steps over", async () => {
    const view = open("(a|)");
    const steps = await recordedAfter(() => compose(view, ")"));
    expect(steps).toEqual([{ kind: "text", text: ")" }]);
  });

  it("does not record the commit again when the editor reads it after the composition", async () => {
    const view = open("|");
    startRecording();
    const composed = compose(view, "n", "你");
    enter(view, "你");
    await composed;
    enter(view, "b");
    expect(stopRecording()).toEqual([{ kind: "text", text: "你b" }]);
  });

  it("records text entered directly once, though a compositionend follows", async () => {
    const view = open("|");
    const steps = await recordedAfter(async () => {
      enter(view, "，");
      composition(view, "compositionend", "，");
    });
    expect(steps).toEqual([{ kind: "text", text: "，" }]);
  });

  it("records nothing composed in a read-only file", async () => {
    const view = open("a|", { extensions: EditorState.readOnly.of(true) });
    const steps = await recordedAfter(async () => {
      composition(view, "compositionstart");
      composition(view, "compositionend", "你");
    });
    expect(steps).toEqual([]);
  });
});

describe("keys that are not the editor's", () => {
  it("leaves out a key an action already ran for", () => {
    const view = open("a|");
    startRecording();
    const taken = (e: Event) => e.preventDefault();
    window.addEventListener("keydown", taken, true);
    press(view, "Enter");
    window.removeEventListener("keydown", taken, true);
    expect(stopRecording()).toEqual([]);
  });

  it("leaves out text a later handler drops, also when an unrelated edit follows", async () => {
    const view = open("|", { extensions: EditorView.inputHandler.of((_v, _f, _t, text) => text === "i") });
    startRecording();
    enter(view, "i");
    await Promise.resolve();
    view.dispatch({ changes: { from: 0, insert: "x" } });
    enter(view, "a");
    expect(stopRecording()).toEqual([{ kind: "text", text: "a" }]);
  });

  it("leaves out text Vim runs as the command that enters Insert mode", () => {
    const append = EditorView.inputHandler.of((view) => {
      view.dom.setAttribute("data-vim-mode", "insert");
      view.dispatch({ selection: { anchor: 1 } });
      return true;
    });
    const view = open("|x", { extensions: [append, EditorView.editorAttributes.of({ "data-openidea-vim": "true" })] });
    view.dom.setAttribute("data-vim-mode", "normal");
    startRecording();
    enter(view, "a");
    expect(stopRecording()).toEqual([]);
  });

  it("leaves out Vim's Normal mode text", () => {
    const vim = (mode: string) =>
      EditorView.editorAttributes.of({ "data-openidea-vim": "true", "data-vim-mode": mode });
    const normal = open("|", { extensions: vim("normal") });
    startRecording();
    type(normal, "，");
    expect(useMacros.getState().recording).toEqual([]);
    type(open("|", { extensions: vim("insert") }), "，");
    type(open("|", { extensions: vim("replace") }), "。");
    expect(stopRecording()).toEqual([{ kind: "text", text: "，。" }]);
  });

  it("records a key once, and only when the open lookup declines it", async () => {
    const source = () => ({ from: 0, options: [{ label: "alpha" }, { label: "beta" }] });
    const view = open("|", { extensions: autocompletion({ override: [source], interactionDelay: 0 }) });
    startCompletion(view);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    startRecording();
    press(view, "ArrowDown");
    expect(useMacros.getState().recording).toEqual([]);
    expect(completionStatus(view.state)).toBe("active");
    press(view, "ArrowRight");
    expect(useMacros.getState().recording).toEqual([{ kind: "key", key: "ArrowRight" }]);
    closeCompletion(view);
    press(view, "ArrowDown");
    expect(stopRecording()).toEqual([
      { kind: "key", key: "ArrowRight" },
      { kind: "key", key: "ArrowDown" },
    ]);
  });

  it.each([
    ["", []],
    [" while a slower source still loads", [() => new Promise<null>(() => {})]],
  ])("leaves out the Enter that accepts a completion%s", async (_, slower) => {
    const source = () => ({ from: 0, options: [{ label: "alpha" }] });
    const view = open("|", { extensions: autocompletion({ override: [source, ...slower], interactionDelay: 0 }) });
    startCompletion(view);
    await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
    startRecording();
    press(view, "Enter");
    expect(content(view)).toBe("alpha|");
    closeCompletion(view);
    press(view, "Enter");
    expect(stopRecording()).toEqual([{ kind: "key", key: "Enter" }]);
  });
});
