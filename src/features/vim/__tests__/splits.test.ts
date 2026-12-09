import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getCM, Vim } from "@replit/codemirror-vim";
import { registerActions } from "@/platform/actions";
import { _handleEx, applyRcCommands, vimExtension } from "../engine";
import { parseVimrc } from "../rc";
import { parseWincmd } from "../splits";

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeView(doc = "one two three") {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ parent, state: EditorState.create({ doc, extensions: vimExtension() }) });
}

function sendKeys(view: EditorView, keys: readonly string[]) {
  const cm = getCM(view)!;
  for (const k of keys) Vim.handleKey(cm as never, k, "user");
}

describe("Vim split and window commands", () => {
  const calls: Array<{ id: string; arg: unknown }> = [];
  let dispose = () => {};

  const SPLIT_ACTION_IDS = [
    "editor.focusLeftSplitter",
    "editor.focusLowerSplitter",
    "editor.focusUpperSplitter",
    "editor.focusRightSplitter",
    "editor.nextSplitter",
    "editor.prevSplitter",
    "editor.focusPreviousSplitter",
    "editor.focusFirstSplitter",
    "editor.focusLastSplitter",
    "editor.splitRight",
    "editor.splitDown",
    "editor.unsplit",
    "editor.closeTab",
    "editor.unsplitAll",
    "editor.equalizeSplits",
    "editor.maximizeSplitHeight",
    "editor.maximizeSplitWidth",
    "editor.resizeSplit",
    "editor.moveSplitterLeft",
    "editor.moveSplitterBottom",
    "editor.moveSplitterTop",
    "editor.moveSplitterRight",
    "editor.swapSplitter",
    "editor.rotateSplitsForward",
    "editor.rotateSplitsBackward",
  ];

  beforeEach(() => {
    calls.length = 0;
    dispose = registerActions(
      SPLIT_ACTION_IDS.map((id) => ({
        id,
        title: id,
        run: ({ arg }) => void calls.push({ id, arg }),
      })),
    );
  });

  afterEach(() => {
    applyRcCommands([]);
    dispose();
  });

  it("dispatches <C-w> focus, split, close, resize, and rearrange commands", async () => {
    const view = makeView();
    try {
      sendKeys(view, ["<C-w>", "h"]);
      sendKeys(view, ["<C-w>", "<Right>"]);
      sendKeys(view, ["2", "<C-w>", "j"]);
      sendKeys(view, ["<C-w>", "w"]);
      sendKeys(view, ["<C-w>", "W"]);
      sendKeys(view, ["<C-w>", "p"]);
      sendKeys(view, ["<C-w>", "t"]);
      sendKeys(view, ["<C-w>", "b"]);
      sendKeys(view, ["<C-w>", "v"]);
      sendKeys(view, ["<C-w>", "s"]);
      sendKeys(view, ["<C-w>", "c"]);
      sendKeys(view, ["<C-w>", "q"]);
      sendKeys(view, ["<C-w>", "o"]);
      sendKeys(view, ["<C-w>", "="]);
      sendKeys(view, ["<C-w>", "_"]);
      sendKeys(view, ["<C-w>", "|"]);
      sendKeys(view, ["3", "<C-w>", ">"]);
      sendKeys(view, ["<C-w>", "-"]);
      sendKeys(view, ["<C-w>", "H"]);
      sendKeys(view, ["<C-w>", "x"]);
      sendKeys(view, ["<C-w>", "r"]);
      sendKeys(view, ["<C-w>", "R"]);
      await tick();

      expect(calls).toEqual([
        { id: "editor.focusLeftSplitter", arg: 1 },
        { id: "editor.focusRightSplitter", arg: 1 },
        { id: "editor.focusLowerSplitter", arg: 2 },
        { id: "editor.nextSplitter", arg: 1 },
        { id: "editor.prevSplitter", arg: 1 },
        { id: "editor.focusPreviousSplitter", arg: undefined },
        { id: "editor.focusFirstSplitter", arg: undefined },
        { id: "editor.focusLastSplitter", arg: undefined },
        { id: "editor.splitRight", arg: undefined },
        { id: "editor.splitDown", arg: undefined },
        { id: "editor.unsplit", arg: undefined },
        { id: "editor.closeTab", arg: undefined },
        { id: "editor.unsplitAll", arg: undefined },
        { id: "editor.equalizeSplits", arg: undefined },
        { id: "editor.maximizeSplitHeight", arg: undefined },
        { id: "editor.maximizeSplitWidth", arg: undefined },
        { id: "editor.resizeSplit", arg: { axis: "row", delta: 15 } },
        { id: "editor.resizeSplit", arg: { axis: "column", delta: -5 } },
        { id: "editor.moveSplitterLeft", arg: undefined },
        { id: "editor.swapSplitter", arg: undefined },
        { id: "editor.rotateSplitsForward", arg: undefined },
        { id: "editor.rotateSplitsBackward", arg: undefined },
      ]);
    } finally {
      view.destroy();
    }
  });

  it("works through both recursive map and noremap rc mappings (such as map <A-l> <C-w>l)", async () => {
    const view = makeView();
    try {
      applyRcCommands(
        parseVimrc(
          ["map <A-l> <C-w>l", "map <A-h> <C-w>h", "nnoremap <A-j> <C-w>j", "nnoremap <A-k> <C-w>k"].join("\n"),
        ).commands,
      );
      sendKeys(view, ["<A-l>", "<A-h>", "<A-j>", "<A-k>"]);
      await tick();

      expect(calls).toEqual([
        { id: "editor.focusRightSplitter", arg: 1 },
        { id: "editor.focusLeftSplitter", arg: 1 },
        { id: "editor.focusLowerSplitter", arg: 1 },
        { id: "editor.focusUpperSplitter", arg: 1 },
      ]);
    } finally {
      view.destroy();
    }
  });

  it("keeps <C-w> deleting the previous word in Insert mode", async () => {
    const view = makeView("hello world");
    try {
      view.dispatch({ selection: { anchor: 11 } });
      sendKeys(view, ["a"]);
      sendKeys(view, ["<C-w>"]);
      await tick();

      expect(view.state.doc.toString()).toBe("hello ");
      expect(calls).toEqual([]);
    } finally {
      view.destroy();
    }
  });

  it("supports :split, :vsplit, :only, :close, and :wincmd Ex commands", async () => {
    const view = makeView();
    try {
      _handleEx(view, "sp");
      _handleEx(view, "vsp");
      _handleEx(view, "clo");
      _handleEx(view, "only");
      _handleEx(view, "wincmd l");
      _handleEx(view, "winc 2 >");
      _handleEx(view, "wincmd =");
      await tick();

      expect(calls).toEqual([
        { id: "editor.splitDown", arg: undefined },
        { id: "editor.splitRight", arg: undefined },
        { id: "editor.unsplit", arg: undefined },
        { id: "editor.unsplitAll", arg: undefined },
        { id: "editor.focusRightSplitter", arg: 1 },
        { id: "editor.resizeSplit", arg: { axis: "row", delta: 10 } },
        { id: "editor.equalizeSplits", arg: undefined },
      ]);
    } finally {
      view.destroy();
    }
  });

  it("parses :wincmd arguments with optional counts", () => {
    expect(parseWincmd("l")).toEqual({ cmd: "l", repeat: 1 });
    expect(parseWincmd("2 >")).toEqual({ cmd: ">", repeat: 2 });
    expect(parseWincmd("3<lt>")).toEqual({ cmd: "<", repeat: 3 });
    expect(parseWincmd("w", 4)).toEqual({ cmd: "w", repeat: 4 });
    expect(parseWincmd("unknown")).toBeNull();
  });
});
