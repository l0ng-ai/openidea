import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeFolding, foldEffect, StreamLanguage } from "@codemirror/language";
import { go } from "@codemirror/legacy-modes/mode/go";
import { EditorSelection, EditorState, Prec } from "@codemirror/state";
import { Decoration, EditorView, keymap, WidgetType } from "@codemirror/view";
import { history, selectAll } from "@codemirror/commands";
import { getCM, Vim } from "@replit/codemirror-vim";
import {
  adjacentEditor,
  embeddedEditorExtensions,
  externalHistory,
  transientChange,
  useEditorRegistry,
  onEditorEvent,
} from "@/editor/api";
import { executeAction, registerAction } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { editCommand } from "../../app/appActions";
import { completionExtension, startCompletion } from "@/editor/lsp/completion";
import { imeSyllableSpaces } from "@/editor/core/cm/imeCommit";
import { _handleEx, applyRcCommands, vimExtension } from "../engine";
import { closeVimActionList, useVimActionList } from "../actionListState";
import { activate } from "../index";
import { useVimMode } from "../mode";
import { parseVimrc } from "../rc";
import { updateVimSettings, useVimSettings, VIM_SETTINGS_KEY } from "../settings";

const tick = () => new Promise((r) => setTimeout(r, 0));
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 50 && !cond(); i++) {
    // oxlint-disable-next-line no-await-in-loop -- polls one tick at a time until the condition holds
    await tick();
  }
  expect(cond()).toBe(true);
};

function makeView(extra = vimExtension()) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ parent, state: EditorState.create({ doc: "one two\nthree", extensions: extra }) });
}

function pressCtrl(view: EditorView, key: string) {
  const event = new KeyboardEvent("keydown", {
    key,
    code: `Key${key.toUpperCase()}`,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  view.contentDOM.dispatchEvent(event);
  return event;
}

describe("Vim mode toggle", () => {
  let dispose = () => {};
  beforeEach(() => {
    localStorage.clear();
    useVimSettings.setState({ enabled: false, handlers: {} }, true);
    dispose = activate();
  });
  afterEach(() => dispose());

  const hasContribution = () => useEditorRegistry.getState().contributions.has("vim");

  it("vim.toggle turns Vim on and off for every editor, live, and persists it", async () => {
    const diffSide = makeView(embeddedEditorExtensions("/p/a.ts"));
    expect(hasContribution()).toBe(false);

    await executeAction("vim.toggle");
    expect(useVimSettings.getState().enabled).toBe(true);
    expect(JSON.parse(localStorage.getItem(VIM_SETTINGS_KEY)!).enabled).toBe(true);
    await until(hasContribution);
    expect(getContext().vimMode).toBe(true);
    expect(diffSide.dom.hasAttribute("data-openidea-vim")).toBe(true);
    expect(getCM(diffSide)).not.toBeNull();

    await executeAction("vim.toggle");
    expect(useVimSettings.getState().enabled).toBe(false);
    expect(hasContribution()).toBe(false);
    expect(getContext()["vim.mode"]).toBe("");
    expect(diffSide.dom.hasAttribute("data-openidea-vim")).toBe(false);
    expect(getCM(diffSide)).toBeNull();
    diffSide.destroy();
  });

  it("follows the setting changed from another window", async () => {
    updateVimSettings({ enabled: true });
    await until(hasContribution);
    localStorage.setItem(VIM_SETTINGS_KEY, JSON.stringify({ enabled: false, handlers: {} }));
    window.dispatchEvent(new StorageEvent("storage", { key: VIM_SETTINGS_KEY }));
    expect(useVimSettings.getState().enabled).toBe(false);
    expect(hasContribution()).toBe(false);
  });
});

describe("Vim engine", () => {
  const ran: string[] = [];
  let disposers: Array<() => void> = [];
  beforeEach(() => {
    ran.length = 0;
    disposers = ["navigate.declaration", "code.reformat", "file.save", "editor.closeTab"].map((id) =>
      registerAction({ id, title: id, run: () => void ran.push(id) }),
    );
  });
  afterEach(() => {
    disposers.forEach((d) => d());
    Vim.mapclear();
  });

  it.each(["", "  "])(
    "draws the Visual Line cursor at Vim's column before and after % (trailing space %j)",
    async (space) => {
      const doc = `func check() {${space}\n\tif ready() {\n\t\trun()\n\t}\n}`;
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({ doc, extensions: [StreamLanguage.define(go), vimExtension()] }),
      });
      const press = (key: string, code: string) =>
        view.contentDOM.dispatchEvent(
          new KeyboardEvent("keydown", { key, code, shiftKey: true, bubbles: true, cancelable: true }),
        );
      const cursor = () => view.dom.querySelector(".cm-fat-cursor")?.textContent;
      vi.spyOn(view, "coordsAtPos").mockReturnValue(new DOMRect(0, 0, 8, 16));
      try {
        press("V", "KeyV");
        expect(view.state.selection.main).toMatchObject({ anchor: 0, head: doc.indexOf("\n") });
        await until(() => cursor() === "f");

        press("%", "Digit5");
        await until(() => cursor() === ")");
        expect(view.state.selection.main).toMatchObject({ anchor: 0, head: doc.indexOf("\n") });
      } finally {
        view.destroy();
      }
    },
  );

  it("leaves IDE overrides to the editor for Select All and paste without a selection", () => {
    const view = makeView([vimExtension(), keymap.of([{ key: "Ctrl-a", run: selectAll }])]);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "n 5" } });
    try {
      useVimSettings.setState({ enabled: true, handlers: {} }, true);
      pressCtrl(view, "a");
      expect(view.state.doc.toString()).toBe("n 6");

      useVimSettings.setState({ enabled: true, handlers: { "Ctrl+A": "ide", "Ctrl+V": "ide" } }, true);
      expect(pressCtrl(view, "a").defaultPrevented).toBe(true);
      expect(view.state.doc.toString()).toBe("n 6");
      expect(view.state.selection.main).toMatchObject({ from: 0, to: 3 });

      view.dispatch({ selection: { anchor: 0 } });
      const paste = pressCtrl(view, "v");
      expect(paste.defaultPrevented).toBe(false);
      expect(getCM(view)!.state.vim!.visualBlock).toBeFalsy();
    } finally {
      useVimSettings.setState({ enabled: false, handlers: {} }, true);
      view.destroy();
    }
  });

  it(":s matches case unless ignorecase is set, with smartcase, \\c / \\C and the i / I flags (#11268)", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const doc = "Xby xby XBY";
    const view = new EditorView({ parent, state: EditorState.create({ doc, extensions: vimExtension() }) });
    const sub = (cmd: string) => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc } });
      _handleEx(view, cmd);
      return view.state.doc.toString();
    };
    try {
      expect(sub("%s/xby/abc/g")).toBe("Xby abc XBY");
      expect(sub("%s/xby/abc/gi")).toBe("abc abc abc");
      expect(sub("%s/\\cxby/abc/g")).toBe("abc abc abc");
      Vim.setOption("ignorecase", true);
      expect(sub("%s/xby/abc/g")).toBe("abc abc abc");
      expect(sub("%s/xby/abc/gI")).toBe("Xby abc XBY");
      expect(sub("%s/\\Cxby/abc/g")).toBe("Xby abc XBY");
      Vim.setOption("smartcase", true);
      expect(sub("%s/Xby/abc/g")).toBe("abc xby XBY");
      expect(sub("%s/xby/abc/g")).toBe("abc abc abc");
    } finally {
      Vim.setOption("ignorecase", false);
      Vim.setOption("smartcase", false);
      view.destroy();
    }
  });

  it("applies ignorecase and smartcase from the rc file until they are removed from it (#13717)", () => {
    const apply = (rc: string) => {
      const { commands, ignored } = parseVimrc(rc);
      expect(ignored).toEqual([]);
      expect(applyRcCommands(commands)).toEqual([]);
      return [Vim.getOption("ignorecase"), Vim.getOption("smartcase")];
    };
    expect(apply("set ignorecase\nset smartcase\nset ic")).toEqual([true, true]);
    expect(apply("set ic")).toEqual([true, false]);
    expect(apply("")).toEqual([false, false]);
  });

  it(":action runs OpenIDEA actions by IdeaVim or OpenIDEA id", async () => {
    const view = makeView();
    _handleEx(view, "action GotoDeclaration");
    _handleEx(view, "action code.reformat");
    _handleEx(view, "action NoSuchAction");
    await tick();
    expect(ran).toEqual(["navigate.declaration", "code.reformat"]);
    view.destroy();
  });

  it(":actionlist and :actionl open the action list dialog with the optional pattern", async () => {
    closeVimActionList();
    const view = makeView();
    try {
      _handleEx(view, "actionlist git merge");
      await tick();
      expect(useVimActionList.getState()).toMatchObject({ open: true, query: "git merge" });

      closeVimActionList();
      _handleEx(view, "actionl");
      await tick();
      expect(useVimActionList.getState()).toMatchObject({ open: true, query: "" });
    } finally {
      closeVimActionList();
      view.destroy();
    }
  });

  it(":w saves, :q closes the tab, :wq does both", async () => {
    const view = makeView();
    _handleEx(view, "w");
    await tick();
    expect(ran).toEqual(["file.save"]);
    _handleEx(view, "q");
    await tick();
    expect(ran).toEqual(["file.save", "editor.closeTab"]);
    ran.length = 0;
    _handleEx(view, "wq");
    await until(() => ran.length === 2);
    expect(ran).toEqual(["file.save", "editor.closeTab"]);
    view.destroy();
  });

  it("applies rc mappings, including <Action>() ones", async () => {
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc("nmap gd <Action>(GotoDeclaration)\nnnoremap H ^").commands);
    Vim.handleKey(cm as never, "g", "user");
    Vim.handleKey(cm as never, "d", "user");
    await tick();
    expect(ran).toEqual(["navigate.declaration"]);
    view.destroy();
  });

  it("applies +=, -= and ^= to list and number options from the rc file", () => {
    try {
      const problems = applyRcCommands(
        parseVimrc("set clipboard+=unnamed\nset cb+=unnamedplus\nset clipboard+=unnamed").commands,
      );
      expect(problems).toEqual([]);
      expect(Vim.getOption("clipboard")).toBe("ideaput,autoselect,unnamed,unnamedplus");
      applyRcCommands(parseVimrc("set clipboard-=autoselect\nset clipboard^=unnamedplus").commands);
      expect(Vim.getOption("clipboard")).toBe("unnamedplus,ideaput");
      applyRcCommands(parseVimrc("set clipboard^=autoselect").commands);
      expect(Vim.getOption("clipboard")).toBe("ideaput,autoselect");
      const timeout = Vim.getOption("insertModeEscKeysTimeout");
      applyRcCommands(
        parseVimrc(
          "set insertModeEscKeysTimeout=100\nset insertModeEscKeysTimeout+=50\nset insertModeEscKeysTimeout^=2\nset insertModeEscKeysTimeout-=60",
        ).commands,
      );
      expect(Vim.getOption("insertModeEscKeysTimeout")).toBe(240);
      expect(applyRcCommands(parseVimrc("set insertModeEscKeysTimeout+=x").commands)).toEqual([
        "insertModeEscKeysTimeout: number required: x",
      ]);
      Vim.setOption("insertModeEscKeysTimeout", timeout);
    } finally {
      Vim.setOption("clipboard", "ideaput,autoselect");
    }
  });

  it("sends u and Ctrl-R to an editor's own history (notebook cells)", () => {
    const history = { undo: vi.fn(), redo: vi.fn() };
    const view = makeView([vimExtension(), externalHistory.of(history)]);
    const cm = getCM(view)!;
    Vim.handleKey(cm as never, "u", "user");
    Vim.handleKey(cm as never, "<C-r>", "user");
    Vim.handleKey(cm as never, "2", "user");
    Vim.handleKey(cm as never, "u", "user");
    expect(history.undo).toHaveBeenCalledTimes(3);
    expect(history.redo).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("applies insert-mode mappings, accepting <esc> in any case", () => {
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc("inoremap jk <esc>").commands);
    Vim.handleKey(cm as never, "i", "user");
    expect(cm.state.vim?.insertMode).toBe(true);
    Vim.handleKey(cm as never, "j", "user");
    Vim.handleKey(cm as never, "k", "user");
    expect(cm.state.vim?.insertMode).toBe(false);
    view.destroy();
  });

  it.each(["inoremap", "imap"])("does nothing for a key mapped to <nop> with %s", (command) => {
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc(`${command} X <nop>\n${command} <C-u> <Nop>\nnnoremap x <NOP>`).commands);
    Vim.handleKey(cm as never, "x", "user");
    Vim.handleKey(cm as never, "i", "user");
    Vim.handleKey(cm as never, "X", "user");
    Vim.handleKey(cm as never, "<C-u>", "user");
    expect(view.state.doc.toString()).toBe("one two\nthree");
    expect(cm.state.vim?.insertMode).toBe(true);
    view.destroy();
  });

  it("runs a mapping with joined flags, and leaves the key of an <expr> one to Vim", () => {
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc("nnoremap <nowait><silent> X x\nnnoremap <expr> j v:count ? 'j' : 'gj'").commands);
    Vim.handleKey(cm as never, "X", "user");
    expect(view.state.doc.toString()).toBe("ne two\nthree");
    Vim.handleKey(cm as never, "j", "user");
    expect(cm.state.vim?.visualMode).toBeFalsy();
    expect(view.state.selection.main.head).toBe("ne two\n".length);
    applyRcCommands([]);
    view.destroy();
  });

  it("breaks insert undo at <C-g>u instead of inserting it literally", () => {
    const view = makeView([vimExtension(), history()]);
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc("inoremap . .<C-g>u").commands);
    Vim.handleKey(cm as never, "i", "user");
    cm.replaceSelection("a");
    Vim.handleKey(cm as never, ".", "user");
    view.dispatch({ changes: { from: view.state.selection.main.head, insert: "b" }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("a.bone two\nthree");

    Vim.handleKey(cm as never, "<Esc>", "user");
    Vim.handleKey(cm as never, "u", "user");
    expect(view.state.doc.toString()).toBe("a.one two\nthree");
    Vim.handleKey(cm as never, "u", "user");
    expect(view.state.doc.toString()).toBe("one two\nthree");
    applyRcCommands([]);
    view.destroy();
  });

  it.each([
    ["<f1>", { key: "F1" }],
    ["<s-tab>", { key: "Tab", shiftKey: true }],
    ["<c-f>", { key: "f", ctrlKey: true }],
    ["<C-S-x>", { key: "X", ctrlKey: true, shiftKey: true }],
    ["<m-x>", { key: "x", altKey: true }],
    ["<d-x>", { key: "x", metaKey: true }],
  ])("matches browser key events for %s", (lhs, event) => {
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc(`nnoremap ${lhs} i`).commands);
    const key = Vim.vimKeyFromEvent(new KeyboardEvent("keydown", event));
    Vim.handleKey(cm as never, key!, "user");
    expect(cm.state.vim?.insertMode).toBe(true);
    view.destroy();
  });

  it("inserts escaped key notation literally", () => {
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc("inoremap jk <LT>Esc><BAR><BSLASH>").commands);
    Vim.handleKey(cm as never, "i", "user");
    Vim.handleKey(cm as never, "j", "user");
    Vim.handleKey(cm as never, "k", "user");
    expect(cm.state.vim?.insertMode).toBe(true);
    expect(view.state.doc.toString()).toBe("<Esc>|\\one two\nthree");
    view.destroy();
  });

  it.each([
    ["gd", "navigate.declaration"],
    ["gi", "navigate.implementation"],
  ])("ends the command after an <Action> mapping (%s)", async (lhs, id) => {
    const d = registerAction({ id, title: id, run: () => void ran.push(id) });
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(
      parseVimrc(`nnoremap gd <Action>(GotoDeclaration)\nnnoremap gi <Action>(GotoImplementation)`).commands,
    );
    // Through keydown: the view plugin, not Vim.handleKey, keeps the typed keys in `status`.
    const press = (key: string) =>
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    press(lhs[0]!);
    await tick();
    // `g` alone is only a prefix of the mapping.
    expect(ran).toEqual([]);
    press(lhs[1]!);
    await tick();
    expect(ran).toEqual([id]);
    // A leftover status draws the half-height pending cursor until the next command.
    expect(cm.state.vim!.status).toBe("");
    expect(cm.state.vim!.inputState.keyBuffer).toEqual([]);
    expect(cm.state.vim!.insertMode).toBe(false);
    applyRcCommands([]);
    view.destroy();
    d();
  });

  it.each(["nmap", "nnoremap", "map"])("runs an <Action> mapping made at the : prompt (%s)", async (cmd) => {
    const d = registerAction({
      id: "navigate.declaration",
      title: "x",
      run: () => void ran.push("navigate.declaration"),
    });
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands([]);
    const before = view.state.doc.toString();
    _handleEx(view, `${cmd} X <Action>(GotoDeclaration)`);
    Vim.handleKey(cm as never, "X", "user");
    await tick();
    expect(ran).toEqual(["navigate.declaration"]);
    // Before: the right-hand side was replayed as keys, typing into the document.
    expect(view.state.doc.toString()).toBe(before);
    expect(cm.state.vim!.insertMode).toBe(false);
    applyRcCommands([]);
    view.destroy();
    d();
  });

  it.each([
    ['let mapleader = " "', ["<Space>", "f", "f"]],
    ['let mapleader = ","', [",", "f", "f"]],
    ['let mapleader = "\\\\"', ["\\", "f", "f"]],
  ])("runs a <leader> mapping whose first key shadows a built-in (%s)", async (leader, keys) => {
    const ran: string[] = [];
    const d = registerAction({ id: "navigate.gotoFile", title: "x", run: () => void ran.push("navigate.gotoFile") });
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc(`${leader}\nnmap <leader>ff <Action>(GotoFile)`).commands);
    for (const k of keys) Vim.handleKey(cm as never, k, "user");
    await tick();
    expect(ran).toEqual(["navigate.gotoFile"]);
    view.destroy();
    d();
  });

  it.each([
    ["nmap dx <Action>(GotoFile)", ["d", "w"], "two\nthree"],
    ["nmap cs <Action>(GotoFile)", ["c", "w"], " two\nthree"],
    ["nnoremap yz yy", ["y", "y", "p"], "one two\none two\nthree"],
  ])("keeps built-in operators a mapping starts with (%s)", async (rc, keys, doc) => {
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc(rc).commands);
    for (const k of keys) Vim.handleKey(cm as never, k, "user");
    await tick();
    expect(view.state.doc.toString()).toBe(doc);
    applyRcCommands([]);
    view.destroy();
  });

  it("keeps built-ins and user mappings consistent across rc reloads that change the leader", async () => {
    const ran: string[] = [];
    const d = registerAction({ id: "navigate.gotoFile", title: "x", run: () => void ran.push("navigate.gotoFile") });
    const view = makeView();
    const cm = getCM(view)!;
    const keys = (...ks: string[]) => ks.forEach((k) => Vim.handleKey(cm as never, k, "user"));
    applyRcCommands(parseVimrc('let mapleader = " "\nnmap <leader>ff <Action>(GotoFile)').commands);
    applyRcCommands(parseVimrc('let mapleader = ","\nnmap <leader>ff <Action>(GotoFile)').commands);
    applyRcCommands(parseVimrc('let mapleader = " "\nnmap <leader>ff <Action>(GotoFile)\nnnoremap Q dd').commands);
    keys("<Space>", "f", "f");
    await tick();
    expect(ran).toEqual(["navigate.gotoFile"]);
    // noremap still reaches the built-ins with a stand-in in the default keymap.
    keys("Q");
    await tick();
    expect(view.state.doc.toString()).toBe("three");
    applyRcCommands([]);
    applyRcCommands([]);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "axbxcx" }, selection: { anchor: 0 } });
    keys("<Space>");
    await tick();
    expect(view.state.selection.main.head).toBe(1);
    keys("f", "x", ";", ",");
    await tick();
    expect(view.state.selection.main.head).toBe(3);
    keys("<Space>", "f", "f");
    await tick();
    expect(ran).toEqual(["navigate.gotoFile"]);
    view.destroy();
    d();
  });

  it("restores the built-in key the leader shadowed once the rc stops using it (#2337)", async () => {
    const view = makeView();
    const cm = getCM(view)!;
    applyRcCommands(parseVimrc('let mapleader = " "\nnmap <leader>ff <Action>(GotoFile)').commands);
    // A later rc without the space leader puts <Space> → l back.
    applyRcCommands(parseVimrc("nmap gd <Action>(GotoDeclaration)").commands);
    Vim.handleKey(cm as never, "<Space>", "user");
    await tick();
    expect(view.state.selection.main.head).toBe(1);
    view.destroy();
  });

  it("keeps an IME composition out of the document in Normal mode", async () => {
    const transient: boolean[] = [];
    const view = makeView([
      vimExtension(),
      EditorView.updateListener.of((u) => {
        for (const tr of u.transactions) if (tr.docChanged) transient.push(!!tr.annotation(transientChange));
      }),
    ]);
    const content = view.contentDOM;
    const composition = (type: string, data: string) =>
      content.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));

    // A composition over a selection replaces it, then restores it.
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    composition("compositionstart", "");
    // Preedit, then the committed character (as CodeMirror reports them).
    view.dispatch({ changes: { from: 0, to: 3, insert: "ni" }, userEvent: "input.type.compose.start" });
    view.dispatch({ changes: { from: 0, to: 2, insert: "你" }, userEvent: "input.type.compose" });
    expect(view.state.doc.toString()).toBe("你 two\nthree");
    composition("compositionend", "你");
    await tick();

    expect(view.state.doc.toString()).toBe("one two\nthree");
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(3);
    // Preedit, commit and the cleanup itself never reach the document model.
    expect(transient).toEqual([true, true, true]);
    view.destroy();
  });

  it("drops direct non-ASCII IME text in Normal mode and keeps it in Insert mode", async () => {
    const view = makeView([vimExtension()]);
    const cm = getCM(view)!;
    const typeText = (text: string) => {
      const { from, to } = view.state.selection.main;
      const insert = () => view.state.update({ changes: { from, to, insert: text }, userEvent: "input.type" });
      if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) {
        view.dispatch(insert());
      }
    };
    try {
      view.dispatch({ selection: { anchor: 0 } });
      typeText("，");
      typeText("。");
      typeText("你好");
      expect(view.state.doc.toString()).toBe("one two\nthree");
      expect(view.state.selection.main.head).toBe(0);
      expect(cm.state.vim?.insertMode).toBe(false);

      Vim.handleKey(cm as never, "i", "user");
      await tick();
      typeText("，");
      expect(view.state.doc.toString()).toBe("，one two\nthree");
    } finally {
      view.destroy();
    }
  });

  it("keeps IME keydowns from running Vim commands in Normal mode", async () => {
    const view = makeView([vimExtension()]);
    const cm = getCM(view)!;
    const press = (key: string, code: string, keyCode: number, isComposing: boolean) => {
      const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, isComposing });
      Object.defineProperty(event, "keyCode", { get: () => keyCode });
      view.contentDOM.dispatchEvent(event);
      return event;
    };
    try {
      Vim.handleKey(cm as never, "x", "user");
      await tick();
      expect(view.state.doc.toString()).toBe("ne two\nthree");
      const head = view.state.selection.main.head;

      const composingJ = press("j", "KeyJ", 229, true);
      expect(composingJ.defaultPrevented).toBe(false);
      expect(view.state.selection.main.head).toBe(head);

      const punctuation = press(".", "Period", 229, false);
      expect(punctuation.defaultPrevented).toBe(false);
      expect(view.state.doc.toString()).toBe("ne two\nthree");
      expect(view.state.selection.main.head).toBe(head);
      expect(cm.state.vim?.insertMode).toBe(false);
    } finally {
      view.destroy();
    }
  });

  it("keeps IME keydowns away from Vim when Normal-mode preedit selects its text", async () => {
    const view = makeView([vimExtension()]);
    const cm = getCM(view)!;
    const content = view.contentDOM;
    const composition = (type: string, data: string) =>
      content.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
    try {
      composition("compositionstart", "");
      view.dispatch({
        changes: { from: 0, insert: "ni" },
        selection: { anchor: 0, head: 2 },
        userEvent: "input.type.compose.start",
      });
      expect(cm.state.vim?.visualMode).toBe(true);
      const event = new KeyboardEvent("keydown", {
        key: "x",
        code: "KeyX",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      Object.defineProperty(event, "keyCode", { get: () => 229 });
      content.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(view.state.doc.toString()).toBe("nione two\nthree");
      composition("compositionend", "");
      await tick();
      expect(view.state.doc.toString()).toBe("one two\nthree");
      expect(cm.state.vim?.visualMode).toBe(false);
    } finally {
      view.destroy();
    }
  });

  it("keeps Normal-mode Vim edits in the document", async () => {
    const transient: boolean[] = [];
    const view = makeView([
      vimExtension(),
      EditorView.updateListener.of((u) => {
        for (const tr of u.transactions) if (tr.docChanged) transient.push(!!tr.annotation(transientChange));
      }),
    ]);
    const cm = getCM(view)!;
    // codemirror-vim labels these `input.type.compose` to group them for undo.
    Vim.handleKey(cm, "x", "user");
    for (const key of ["w", "c", "i", "w"]) Vim.handleKey(cm, key, "user");
    await tick();
    view.dispatch(view.state.replaceSelection("2"));
    Vim.handleKey(cm, "<Esc>", "user");
    await tick();

    expect(view.state.doc.toString()).toBe("ne 2\nthree");
    expect(transient).not.toContain(true);
    view.destroy();
  });

  it("removes a whole composition whose commit shares text with the preedit", async () => {
    const view = makeView([vimExtension()]);
    const composition = (type: string, data: string) =>
      view.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));

    view.dispatch({ selection: { anchor: 4 } });
    composition("compositionstart", "");
    view.dispatch({ changes: { from: 4, insert: "かんじを" }, userEvent: "input.type.compose.start" });
    // CodeMirror reports the conversion as a minimal diff: the shared `を` is not part of it.
    view.dispatch({ changes: { from: 4, to: 7, insert: "漢字" }, userEvent: "input.type.compose" });
    expect(view.state.doc.toString()).toBe("one 漢字をtwo\nthree");
    composition("compositionend", "漢字を");
    await tick();

    expect(view.state.doc.toString()).toBe("one two\nthree");
    expect(view.state.selection.main.head).toBe(4);
    view.destroy();
  });

  describe("the key typed right after a Normal-mode composition (see imeNextKey)", () => {
    /** Text input as CodeMirror's `applyDOMChange` delivers it: inputHandlers first. */
    const typeText = (view: EditorView, text: string) => {
      const { from, to } = view.state.selection.main;
      const insert = () => view.state.update({ changes: { from, to, insert: text }, userEvent: "input.type" });
      if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) {
        view.dispatch(insert());
      }
    };
    /** `ㄱ` composed at the cursor, then ended by an input source switch. */
    const composeKorean = (view: EditorView) => {
      const composition = (type: string, data: string) =>
        view.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
      const at = view.state.selection.main.head;
      composition("compositionstart", "");
      composition("compositionupdate", "ㄱ");
      view.dispatch({ changes: { from: at, insert: "ㄱ" }, userEvent: "input.type.compose.start" });
      composition("compositionend", "ㄱ");
    };

    /** A key's keydown, then the text it types. jsdom reports an Apple vendor, so CodeMirror
     * treats it as Safari and drops the keydown within 100ms of `compositionend`. */
    const press = (view: EditorView, key: string, text: string) => {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      typeText(view, text);
    };
    let clock = 0;
    beforeEach(() => {
      clock = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => clock);
    });
    afterEach(() => vi.restoreAllMocks());

    it("runs it once as a Vim key when it arrives before or after the cleanup", async () => {
      for (const beforeCleanup of [false, true]) {
        const view = makeView();
        composeKorean(view);
        // oxlint-disable-next-line no-await-in-loop -- the tick must finish before dispatching this case's keydown
        if (!beforeCleanup) await tick();
        view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
        expect(view.state.selection.main.head).toBe(8);
        typeText(view, "j");
        // oxlint-disable-next-line no-await-in-loop -- assertions depend on this tick before the next case starts
        await tick();
        expect(view.state.doc.toString()).toBe("one two\nthree");
        expect(view.state.selection.main.head).toBe(8);
        view.destroy();
      }
    });

    it("maps Space and Enter like a keydown and completes a pending operator", async () => {
      const view = makeView();
      composeKorean(view);
      await tick();
      press(view, " ", " ");
      expect(view.state.selection.main.head).toBe(1);
      composeKorean(view);
      await tick();
      press(view, "Enter", "\n");
      expect(view.state.selection.main.head).toBe(8);

      view.dispatch({ selection: { anchor: 0 } });
      Vim.handleKey(getCM(view)!, "d", "user");
      composeKorean(view);
      await tick();
      press(view, "j", "j");
      await tick();
      expect(view.state.doc.toString()).toBe("");
      view.destroy();
    });

    it("drops the text an input method echoes after a key Vim took outside Insert mode (#4402)", async () => {
      const view = makeView();
      press(view, "j", "j");
      expect(view.state.doc.toString()).toBe("one two\nthree");
      expect(view.state.selection.main.head).toBe(8);
      press(view, "i", "i");
      expect(view.state.doc.toString()).toBe("one two\nthree");
      // Keys typed in the new Insert mode stay text, even the same letter.
      press(view, "i", "i");
      expect(view.state.doc.toString()).toBe("one two\nithree");
      view.destroy();
    });

    it("never writes direct text input into a Normal-mode document", async () => {
      const view = makeView();
      composeKorean(view);
      await tick();
      // Past CodeMirror's 100ms, inside ours: the keydown reaches Vim.
      clock += 150;
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
      expect(view.state.selection.main.head).toBe(1);
      // Text input outside a composition (macOS Pinyin / Sogou) acts as a Vim key, not text.
      typeText(view, "j");
      expect(view.state.doc.toString()).toBe("one two\nthree");
      expect(view.state.selection.main.head).toBe(9);

      composeKorean(view);
      await tick();
      clock += 1000;
      typeText(view, "x");
      expect(view.state.doc.toString()).toBe("one two\ntree");
      view.destroy();
    });
  });

  describe("macOS IME regressions", () => {
    type ImeKeyInit = KeyboardEventInit & { keyCode?: number };
    const press = (view: EditorView, init: ImeKeyInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      view.contentDOM.dispatchEvent(event);
      return event;
    };
    const trailingCommitKey = (view: EditorView, key: string, code: string) =>
      press(view, { key, code, keyCode: 229, isComposing: false });
    const composition = (view: EditorView, type: string, data: string) =>
      view.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
    const typeText = (view: EditorView, text: string) => {
      const { from, to } = view.state.selection.main;
      const insert = () => view.state.update({ changes: { from, to, insert: text }, userEvent: "input.type" });
      if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) {
        view.dispatch(insert());
      }
    };
    const enterInsert = (view: EditorView) => {
      press(view, { key: "i", code: "KeyI" });
      expect(getCM(view)?.state.vim?.insertMode).toBe(true);
    };

    it.each([true, false])("exits Insert mode on Esc right after a commit (trailing key: %s)", (trailing) => {
      let clock = 1000;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      const view = makeView();
      try {
        enterInsert(view);
        view.dispatch({ selection: { anchor: 3 } });
        composition(view, "compositionstart", "");
        composition(view, "compositionend", "你");
        if (trailing) expect(trailingCommitKey(view, " ", "Space").defaultPrevented).toBe(false);
        clock += 20;
        press(view, { key: "Escape", code: "Escape" });
        expect(getCM(view)?.state.vim?.insertMode).toBe(false);
        expect(view.state.doc.toString()).toBe("one two\nthree");
      } finally {
        vi.restoreAllMocks();
        view.destroy();
      }
    });

    it("runs inoremap jk right after a commit and trailing keyCode 229 key", () => {
      let clock = 1000;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      applyRcCommands(parseVimrc("inoremap jk <esc>").commands);
      const view = makeView();
      try {
        enterInsert(view);
        composition(view, "compositionstart", "");
        composition(view, "compositionend", "你");
        trailingCommitKey(view, " ", "Space");
        clock += 40;
        press(view, { key: "j", code: "KeyJ", keyCode: 74 });
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
        press(view, { key: "k", code: "KeyK", keyCode: 75 });
        expect(getCM(view)?.state.vim?.insertMode).toBe(false);
        expect(view.state.doc.toString()).toBe("one two\nthree");
      } finally {
        vi.restoreAllMocks();
        view.destroy();
      }
    });

    it.each(["i", "d", "a", "o", "c", "v", "r"])(
      "does not replay a Pinyin %s commit as a Vim command in Normal mode",
      async (letter) => {
        const view = makeView();
        try {
          composition(view, "compositionstart", "");
          view.dispatch({ changes: { from: 0, insert: letter }, userEvent: "input.type.compose.start" });
          composition(view, "compositionend", letter);
          await tick();
          const cm = getCM(view)!;
          expect(view.state.doc.toString()).toBe("one two\nthree");
          expect(view.state.selection.main.head).toBe(0);
          expect(cm.state.vim?.insertMode).toBe(false);
          expect(cm.state.vim?.inputState.operator).toBeFalsy();
          // The next key runs as a plain Normal-mode key, not inside Insert mode or an operator.
          press(view, { key: "j", code: "KeyJ", keyCode: 74 });
          expect(cm.state.vim?.insertMode).toBe(false);
          expect(cm.state.vim?.visualMode).toBe(false);
          expect(view.state.doc.toString()).toBe("one two\nthree");
          expect(view.state.selection.main.head).toBe(8);
        } finally {
          view.destroy();
        }
      },
    );

    it("replays an ASCII letter committed by a dead-key composition", async () => {
      const view = makeView();
      try {
        press(view, { key: "Dead", code: "Quote", keyCode: 229, isComposing: false });
        composition(view, "compositionstart", "");
        view.dispatch({ changes: { from: 0, insert: "a" }, userEvent: "input.type.compose.start" });
        composition(view, "compositionend", "a");
        await tick();
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
      } finally {
        view.destroy();
      }
    });

    it("does not insert direct ASCII input-method text or run trailing keyCode 229 keys twice", () => {
      // macOS Pinyin (SCIM): digits and `/` arrive as plain insertText, then keydown 229.
      const scim = makeView();
      try {
        scim.dispatch({ selection: { anchor: 0 } });
        const cm = getCM(scim)!;
        typeText(scim, "1");
        expect(scim.state.doc.toString()).toBe("one two\nthree");
        expect(cm.state.vim?.inputState.keyBuffer).toEqual(["1"]);
        trailingCommitKey(scim, "1", "Digit1");
        expect(scim.state.doc.toString()).toBe("one two\nthree");
        expect(cm.state.vim?.inputState.keyBuffer).toEqual(["1"]);
        typeText(scim, "/");
        expect(scim.state.doc.toString()).toBe("one two\nthree");
        trailingCommitKey(scim, "/", "Slash");
        expect(scim.state.doc.toString()).toBe("one two\nthree");
      } finally {
        scim.destroy();
      }

      // Sogou: Space is direct insertText, then Shift (keyCode 229) and real keys.
      const sogou = makeView();
      try {
        typeText(sogou, " ");
        expect(sogou.state.doc.toString()).toBe("one two\nthree");
        expect(sogou.state.selection.main.head).toBe(1);
        trailingCommitKey(sogou, " ", "Space");
        expect(sogou.state.selection.main.head).toBe(1);
        trailingCommitKey(sogou, "Shift", "ShiftLeft");
        press(sogou, { key: "j", code: "KeyJ", keyCode: 74 });
        expect(sogou.state.doc.toString()).toBe("one two\nthree");
        expect(sogou.state.selection.main.head).toBe(9);
      } finally {
        sogou.destroy();
      }
    });

    it("preserves a multi-line Visual selection through an IME composition", async () => {
      const transient: boolean[] = [];
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: "one two\nthree four\nfive six",
          extensions: [
            vimExtension(),
            EditorView.updateListener.of((u) => {
              for (const tr of u.transactions) if (tr.docChanged) transient.push(!!tr.annotation(transientChange));
            }),
          ],
        }),
      });
      try {
        const cm = getCM(view)!;
        view.focus();
        view.dispatch({ selection: { anchor: 0 } });
        Vim.handleKey(cm as never, "v", "user");
        Vim.handleKey(cm as never, "j", "user");
        expect(cm.state.vim?.visualMode).toBe(true);
        expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 9 });
        transient.length = 0;

        composition(view, "compositionstart", "");
        composition(view, "compositionupdate", "n");
        view.dispatch({ changes: { from: 0, to: 0, insert: "n" }, userEvent: "input.type.compose.start" });
        view.dispatch({ changes: { from: 0, to: 1, insert: "你" }, userEvent: "input.type.compose" });
        composition(view, "compositionend", "你");
        await tick();

        expect(view.state.doc.toString()).toBe("one two\nthree four\nfive six");
        expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 9 });
        expect(cm.state.vim?.visualMode).toBe(true);
        // CodeMirror's selection deletion when the composition starts is temporary too.
        expect(transient.length).toBeGreaterThan(0);
        expect(transient.every(Boolean)).toBe(true);
      } finally {
        view.destroy();
      }
    });

    it("stops the trailing commit key after a Visual-mode composition", async () => {
      const view = makeView();
      try {
        const cm = getCM(view)!;
        view.dispatch({ selection: { anchor: 0 } });
        Vim.handleKey(cm as never, "v", "user");
        Vim.handleKey(cm as never, "l", "user");
        expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 2 });
        composition(view, "compositionstart", "");
        view.dispatch({ changes: { from: 0, to: 2, insert: "n" }, userEvent: "input.type.compose.start" });
        view.dispatch({ changes: { from: 0, to: 1, insert: "你" }, userEvent: "input.type.compose" });
        composition(view, "compositionend", "你");
        await tick();
        trailingCommitKey(view, " ", "Space");
        expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 2 });
        expect(view.state.doc.toString()).toBe("one two\nthree");
        expect(cm.state.vim?.visualMode).toBe(true);
      } finally {
        view.destroy();
      }
    });

    it("finishes a composition synchronously when a new one starts before its cleanup timer", async () => {
      const view = makeView();
      try {
        view.dispatch({ selection: { anchor: 4 } });
        composition(view, "compositionstart", "");
        view.dispatch({ changes: { from: 4, insert: "你" }, userEvent: "input.type.compose.start" });
        composition(view, "compositionend", "你");
        // Before the setTimeout(0) cleanup runs, another composition begins.
        composition(view, "compositionstart", "");
        expect(view.state.doc.toString()).toBe("one two\nthree");
        view.dispatch({ changes: { from: 4, insert: "好" }, userEvent: "input.type.compose.start" });
        composition(view, "compositionend", "好");
        await tick();
        expect(view.state.doc.toString()).toBe("one two\nthree");
        expect(view.state.selection.main.head).toBe(4);
      } finally {
        view.destroy();
      }
    });

    it("drops direct non-ASCII text arriving before a finished composition's cleanup", async () => {
      const view = makeView();
      try {
        view.dispatch({ selection: { anchor: 4 } });
        composition(view, "compositionstart", "");
        view.dispatch({ changes: { from: 4, insert: "你" }, userEvent: "input.type.compose.start" });
        composition(view, "compositionend", "你");
        // Chinese punctuation inserted directly before the setTimeout(0) cleanup.
        typeText(view, "，");
        await tick();
        expect(view.state.doc.toString()).toBe("one two\nthree");
        expect(view.state.selection.main.head).toBe(4);
      } finally {
        view.destroy();
      }
    });

    it("restores the document when a candidate commits without compositionend", () => {
      // WeChat Input Method commits `你好` with `insertReplacementText` and `isComposing: false`,
      // and never fires `compositionend`; CodeMirror ends its composing state on `beforeinput`.
      const view = makeView();
      try {
        view.dispatch({ selection: { anchor: 4 } });
        composition(view, "compositionstart", "");
        view.dispatch({ changes: { from: 4, insert: "ni'hao" }, userEvent: "input.type.compose.start" });
        view.contentDOM.dispatchEvent(
          new InputEvent("beforeinput", {
            inputType: "insertReplacementText",
            isComposing: false,
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(view.composing).toBe(false);
        typeText(view, "你好");
        expect(view.state.doc.toString()).toBe("one two\nthree");
        expect(view.state.selection.main.head).toBe(4);
        expect(getCM(view)?.state.vim?.insertMode).toBe(false);
      } finally {
        view.destroy();
      }
    });

    it("keeps composition input temporary after CodeMirror drops its composing flag", async () => {
      // WebKit sometimes skips compositionend; CodeMirror synthesizes one and labels the next
      // composition update `input.type` instead of `input.type.compose`.
      const transient: boolean[] = [];
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: "one two\nthree",
          extensions: [
            vimExtension(),
            EditorView.updateListener.of((u) => {
              for (const tr of u.transactions) if (tr.docChanged) transient.push(!!tr.annotation(transientChange));
            }),
          ],
        }),
      });
      try {
        composition(view, "compositionstart", "");
        view.dispatch({ changes: { from: 0, insert: "n" }, userEvent: "input.type.compose.start" });
        view.dispatch({ changes: { from: 1, insert: "i" }, userEvent: "input.type" });
        composition(view, "compositionend", "ni");
        await tick();
        expect(transient.slice(0, 2)).toEqual([true, true]);
        expect(transient.every(Boolean)).toBe(true);
        expect(view.state.doc.toString()).toBe("one two\nthree");
      } finally {
        view.destroy();
      }
    });
  });

  it("replays a dead-key composition as a Vim command and keeps insert-mode IME input", async () => {
    const view = makeView();
    const content = view.contentDOM;
    const cm = getCM(view)!;
    const composition = (type: string, data: string) =>
      content.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));

    // `^` (first non-blank) at column 5.
    view.dispatch({ selection: { anchor: 5 } });
    composition("compositionstart", "");
    view.dispatch({ changes: { from: 5, insert: "^" }, userEvent: "input.type.compose.start" });
    composition("compositionend", "^");
    await tick();
    expect(view.state.doc.toString()).toBe("one two\nthree");
    expect(view.state.selection.main.head).toBe(0);

    // IME input in Insert mode is ordinary text.
    Vim.handleKey(cm as never, "i", "user");
    await tick();
    composition("compositionstart", "");
    view.dispatch({ changes: { from: 0, insert: "你" }, userEvent: "input.type.compose.start" });
    composition("compositionend", "你");
    await tick();
    expect(view.state.doc.toString()).toBe("你one two\nthree");
    view.destroy();
  });

  it("restores the focused cursor style when the window regains focus", async () => {
    const view = makeView();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const frame = () => new Promise((r) => setTimeout(r, 30));
      vi.spyOn(view, "coordsAtPos").mockReturnValue(new DOMRect(0, 0, 8, 16));
      view.focus();
      await until(() => view.dom.classList.contains("cm-focused"));
      await frame();
      const beforeBlur = view.dom.querySelector(".cm-fat-cursor");
      expect(beforeBlur).not.toBeNull();
      hasFocus.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
      await until(() => !view.dom.classList.contains("cm-focused"));
      await frame();
      const afterBlur = view.dom.querySelector(".cm-fat-cursor");
      expect(afterBlur).not.toBeNull();
      expect(afterBlur).not.toBe(beforeBlur);
      hasFocus.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      await until(() => view.dom.classList.contains("cm-focused"));
      await frame();
      const afterFocus = view.dom.querySelector(".cm-fat-cursor");
      expect(afterFocus).not.toBeNull();
      expect(afterFocus).not.toBe(afterBlur);
    } finally {
      hasFocus.mockRestore();
      view.destroy();
    }
  });

  it("hides the block cursor while the editor is not focused", async () => {
    const view = makeView();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const frame = () => new Promise((r) => setTimeout(r, 30));
      vi.spyOn(view, "coordsAtPos").mockReturnValue(new DOMRect(0, 0, 8, 16));
      const cursor = () => view.dom.querySelector<HTMLElement>(".cm-fat-cursor");
      view.focus();
      await until(() => view.dom.classList.contains("cm-focused"));
      await frame();
      expect(cursor()).not.toBeNull();
      expect(getComputedStyle(cursor()!).display).not.toBe("none");
      hasFocus.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
      await until(() => !view.dom.classList.contains("cm-focused"));
      await frame();
      expect(cursor()).not.toBeNull();
      expect(getComputedStyle(cursor()!).display).toBe("none");
    } finally {
      hasFocus.mockRestore();
      view.destroy();
    }
  });

  it("publishes the mode and leaves Insert mode on the Escape that closes a popup", () => {
    let popupOpen = true;
    const closePopup = Prec.highest(
      keymap.of([{ key: "Escape", run: () => (popupOpen ? !(popupOpen = false) : false) }]),
    );
    const modes: string[] = [];
    const offModes = onEditorEvent((event) => {
      if (event.type === "inputModeChanged") {
        expect(event.path).toBe("/p/a.ts");
        modes.push(event.mode);
      }
    });
    const view = makeView([
      vimExtension({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false }),
      closePopup,
    ]);
    view.focus();
    const cm = getCM(view)!;
    Vim.handleKey(cm as never, "i", "user");
    expect(cm.state.vim?.insertMode).toBe(true);
    const escape = () =>
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }),
      );
    escape();
    expect(popupOpen).toBe(false);
    expect(cm.state.vim?.insertMode).toBe(false);
    Vim.handleKey(cm as never, "v", "user");
    expect(useVimMode.getState().mode).toBe("visual");
    expect(getContext()["vim.mode"]).toBe("visual");
    expect(modes).toEqual(expect.arrayContaining(["insert", "normal", "visual"]));
    offModes();
    view.destroy();
  });

  it("runs the editor's Escape bindings once when Insert mode ends", () => {
    let runs = 0;
    const countEscape = Prec.lowest(
      keymap.of([
        {
          key: "Escape",
          run: () => {
            runs++;
            return false;
          },
        },
      ]),
    );
    const view = makeView([vimExtension(), countEscape]);
    view.focus();
    const cm = getCM(view)!;
    Vim.handleKey(cm as never, "i", "user");
    view.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }),
    );
    // Vim prevents the default on Escape, so CodeMirror does not replay the keymap.
    expect(cm.state.vim?.insertMode).toBe(false);
    expect(runs).toBe(1);
    view.destroy();
  });

  describe("Insert mode IME keys", () => {
    type ImeKeyInit = KeyboardEventInit & { keyCode?: number };
    const press = (view: EditorView, init: ImeKeyInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      view.contentDOM.dispatchEvent(event);
      return event;
    };
    const composition = (view: EditorView, type: string, data: string) =>
      view.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
    const enterInsert = (view: EditorView) => {
      press(view, { key: "i", code: "KeyI" });
      expect(getCM(view)?.state.vim?.insertMode).toBe(true);
    };
    const imeKey = (view: EditorView, key: string, init: ImeKeyInit = {}) =>
      press(view, { key, code: key, keyCode: 229, isComposing: true, ...init });

    it.each([
      ["Escape", { key: "Escape", code: "Escape" }],
      ["Enter", { key: "Enter", code: "Enter" }],
      ["Space", { key: " ", code: "Space" }],
      ["ArrowLeft", { key: "ArrowLeft", code: "ArrowLeft" }],
      ["ArrowDown", { key: "ArrowDown", code: "ArrowDown" }],
      ["Backspace", { key: "Backspace", code: "Backspace" }],
    ] as const)("leaves a composing %s to the input method", (_name, init) => {
      const editorKeys: string[] = [];
      const editorKeymap = Prec.highest(
        keymap.of(
          ["Escape", "Enter", " ", "ArrowLeft", "ArrowDown", "Backspace"].map((key) => ({
            key,
            run: () => {
              editorKeys.push(key);
              return true;
            },
          })),
        ),
      );
      const view = makeView([vimExtension(), editorKeymap]);
      try {
        enterInsert(view);
        view.dispatch({ selection: { anchor: 3 } });
        composition(view, "compositionstart", "");
        const event = imeKey(view, init.key, init);
        expect(event.defaultPrevented).toBe(false);
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
        expect(editorKeys).toEqual([]);
        expect(view.state.doc.toString()).toBe("one two\nthree");
        expect(view.state.selection.main.head).toBe(3);
      } finally {
        view.destroy();
      }
    });

    it("keeps a composing Escape from closing an open editor popup", () => {
      let popupOpen = true;
      const closePopup = Prec.highest(
        keymap.of([{ key: "Escape", run: () => (popupOpen ? !(popupOpen = false) : false) }]),
      );
      const view = makeView([vimExtension(), closePopup]);
      try {
        enterInsert(view);
        composition(view, "compositionstart", "");
        const event = imeKey(view, "Escape");
        expect(event.defaultPrevented).toBe(false);
        expect(popupOpen).toBe(true);
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
      } finally {
        view.destroy();
      }
    });

    it("does not run an insert mapping for composing pinyin keys, while ordinary keys still map", () => {
      let clock = 1000;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      applyRcCommands(parseVimrc("inoremap jk <esc>").commands);
      const view = makeView();
      try {
        enterInsert(view);
        composition(view, "compositionstart", "");
        expect(imeKey(view, "j").defaultPrevented).toBe(false);
        expect(imeKey(view, "k").defaultPrevented).toBe(false);
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
        expect(view.state.doc.toString()).toBe("one two\nthree");
        composition(view, "compositionend", "");
        // Past CodeMirror's 100ms Safari composition guard.
        clock += 150;

        press(view, { key: "j", code: "KeyJ" });
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
        press(view, { key: "k", code: "KeyK" });
        expect(getCM(view)?.state.vim?.insertMode).toBe(false);
      } finally {
        vi.restoreAllMocks();
        view.destroy();
      }
    });

    it.each([
      ["Escape", { key: "Escape", code: "Escape" }],
      ["Enter", { key: "Enter", code: "Enter" }],
      ["Space", { key: " ", code: "Space" }],
    ] as const)("leaves the commit %s after compositionend (keyCode 229) to the input method", (_name, init) => {
      let clock = 1000;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      const editorKeys: string[] = [];
      const editorKeymap = Prec.highest(
        keymap.of(
          ["Escape", "Enter", " "].map((key) => ({
            key,
            run: () => {
              editorKeys.push(key);
              return true;
            },
          })),
        ),
      );
      const view = makeView([vimExtension(), editorKeymap]);
      try {
        enterInsert(view);
        composition(view, "compositionstart", "");
        composition(view, "compositionend", "你");
        // Past CodeMirror's 100ms Safari composition guard.
        clock += 150;
        const event = press(view, { ...init, keyCode: 229, isComposing: false });
        expect(event.defaultPrevented).toBe(false);
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
        expect(editorKeys).toEqual([]);
        expect(view.state.doc.toString()).toBe("one two\nthree");
      } finally {
        vi.restoreAllMocks();
        view.destroy();
      }
    });

    it("keeps Ctrl-N and Ctrl-P from moving an open lookup while composing", async () => {
      const source = (ctx: { pos: number }) => ({
        from: ctx.pos,
        options: [{ label: "alpha" }, { label: "bravo" }, { label: "charlie" }],
      });
      const view = makeView([
        completionExtension(),
        EditorState.languageData.of(() => [{ openideaCompletion: source }]),
        vimExtension(),
      ]);
      const selected = () => document.querySelector("li[aria-selected=true] .cm-completionLabel")?.textContent;
      try {
        enterInsert(view);
        startCompletion(view);
        await until(() => selected() === "alpha");
        // Past CodeMirror's completion interaction delay.
        await new Promise((resolve) => setTimeout(resolve, 120));
        composition(view, "compositionstart", "");
        const next = imeKey(view, "n", { code: "KeyN", ctrlKey: true });
        expect(next.defaultPrevented).toBe(false);
        expect(selected()).toBe("alpha");
        const previous = imeKey(view, "p", { code: "KeyP", ctrlKey: true });
        expect(previous.defaultPrevented).toBe(false);
        expect(selected()).toBe("alpha");
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
        composition(view, "compositionend", "");
        // Past CodeMirror's 100ms Safari composition guard.
        await new Promise((resolve) => setTimeout(resolve, 120));

        press(view, { key: "n", code: "KeyN", ctrlKey: true });
        expect(selected()).toBe("bravo");
      } finally {
        view.destroy();
      }
    });

    it("commits Chinese once without extra keys and keeps candidate cancel in Insert mode", async () => {
      let clock = 1000;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      const view = makeView([vimExtension(), history()]);
      try {
        enterInsert(view);
        composition(view, "compositionstart", "");
        imeKey(view, "n");
        imeKey(view, "i");
        view.dispatch({
          changes: { from: 0, insert: "ni" },
          selection: { anchor: 2 },
          userEvent: "input.type.compose.start",
        });
        // Space picks the candidate; it must not become a space in the document or a Vim key.
        expect(imeKey(view, " ", { code: "Space" }).defaultPrevented).toBe(false);
        composition(view, "compositionupdate", "你");
        view.dispatch({
          changes: { from: 0, to: 2, insert: "你" },
          selection: { anchor: 1 },
          userEvent: "input.type.compose",
        });
        composition(view, "compositionend", "你");
        await tick();
        expect(view.state.doc.toString()).toBe("你one two\nthree");
        expect(view.state.selection.main.head).toBe(1);
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);

        // Cancelling a candidate leaves the document and Insert mode alone.
        clock += 150;
        composition(view, "compositionstart", "");
        imeKey(view, "Escape");
        composition(view, "compositionend", "");
        await tick();
        expect(view.state.doc.toString()).toBe("你one two\nthree");
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);

        // Ordinary Escape still exits Insert mode; undo and redo cover the Chinese commit.
        clock += 150;
        press(view, { key: "Escape", code: "Escape" });
        expect(getCM(view)?.state.vim?.insertMode).toBe(false);
        press(view, { key: "u", code: "KeyU" });
        expect(view.state.doc.toString()).toBe("one two\nthree");
        press(view, { key: "r", code: "KeyR", ctrlKey: true });
        expect(view.state.doc.toString()).toBe("你one two\nthree");
      } finally {
        vi.restoreAllMocks();
        view.destroy();
      }
    });

    it("keeps the Pinyin input-source switch commit correction in Insert mode", async () => {
      const view = makeView([vimExtension(), imeSyllableSpaces]);
      try {
        enterInsert(view);
        composition(view, "compositionstart", "");
        imeKey(view, "o");
        composition(view, "compositionupdate", "ni hao");
        view.dispatch({
          changes: { from: 0, insert: "ni hao" },
          selection: { anchor: 6 },
          userEvent: "input.type.compose.start",
        });
        composition(view, "compositionend", "ni hao");
        await tick();
        expect(view.state.doc.toString()).toBe("nihaoone two\nthree");
        expect(getCM(view)?.state.vim?.insertMode).toBe(true);
      } finally {
        view.destroy();
      }
    });

    it("still accepts ordinary Insert mode text and mappings after IME input", () => {
      let clock = 1000;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      applyRcCommands(parseVimrc("inoremap jk <esc>").commands);
      const view = makeView();
      try {
        enterInsert(view);
        composition(view, "compositionstart", "");
        imeKey(view, "Escape");
        composition(view, "compositionend", "");
        // Past CodeMirror's 100ms Safari composition guard.
        clock += 150;
        view.dispatch({ changes: { from: 0, insert: "a" }, userEvent: "input.type" });
        expect(view.state.doc.toString()).toBe("aone two\nthree");
        press(view, { key: "j", code: "KeyJ" });
        press(view, { key: "k", code: "KeyK" });
        expect(getCM(view)?.state.vim?.insertMode).toBe(false);
        press(view, { key: "i", code: "KeyI" });
        view.dispatch({ changes: { from: 1, insert: "b" }, userEvent: "input.type" });
        expect(view.state.doc.toString()).toBe("abone two\nthree");
      } finally {
        vi.restoreAllMocks();
        view.destroy();
      }
    });
  });
});

describe("Vim Ctrl+V", () => {
  const pasted = "PASTED";
  const readText = vi.fn<() => Promise<string>>();
  let view: EditorView;
  let unregisterPaste: () => void;

  beforeEach(() => {
    view = makeView();
    view.focus();
    unregisterPaste = registerAction({ id: "edit.paste", title: "Paste", run: editCommand("paste") });
    readText.mockReset().mockResolvedValue(pasted);
    vi.stubGlobal("navigator", { clipboard: { readText }, userAgent: navigator.userAgent });
    // jsdom does not implement the native insertText command.
    document.execCommand = (command, _showUI, value) => {
      if (command !== "insertText" || value === undefined) return false;
      view.dispatch(view.state.replaceSelection(value));
      return true;
    };
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
  });

  afterEach(() => {
    unregisterPaste();
    Reflect.deleteProperty(document, "execCommand");
    vi.unstubAllGlobals();
    useVimSettings.setState({ enabled: false, handlers: {} }, true);
    view.destroy();
  });

  it("replaces a Visual selection with the IDE handler", async () => {
    useVimSettings.setState({ enabled: true, handlers: { "Ctrl+V": "ide" } }, true);
    const cm = getCM(view)!;
    Vim.handleKey(cm, "v", "user");
    Vim.handleKey(cm, "e", "user");
    let finishRead = (_text: string) => {};
    readText.mockReturnValueOnce(new Promise((resolve) => (finishRead = resolve)));

    expect(pressCtrl(view, "v").defaultPrevented).toBe(true);
    await tick();
    expect(view.state.selection.main).toMatchObject({ from: 0, to: 3 });
    expect(view.dom.getAttribute("data-vim-mode")).toBe("visual");
    finishRead(pasted);
    await tick();

    expect(view.state.doc.toString()).toBe("PASTED two\nthree");
    expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");
  });

  it("keeps Vim's Visual block on a mouse selection with the default handler, as IdeaVim does", async () => {
    view.dispatch({ selection: { anchor: 0, head: 3 }, userEvent: "select.pointer" });
    expect(view.dom.getAttribute("data-vim-mode")).toBe("visual");

    pressCtrl(view, "v");
    await tick();

    expect(view.state.doc.toString()).toBe("one two\nthree");
  });

  it("pastes in Insert mode and stays there", async () => {
    Vim.handleKey(getCM(view)!, "i", "user");

    expect(pressCtrl(view, "v").defaultPrevented).toBe(true);
    await tick();

    expect(view.state.doc.toString()).toBe("PASTEDone two\nthree");
    expect(view.dom.getAttribute("data-vim-mode")).toBe("insert");
  });
});

describe("Vim logical line motions", () => {
  const key = (view: EditorView, k: string) =>
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));

  it.each(['    println!("middle");', ""])("j and k stop on %j when the visual hit test overshoots", (middle) => {
    const view = new EditorView({
      parent: document.body,
      doc: ['    println!("first");', middle, '    println!("last");'].join("\n"),
      extensions: vimExtension(),
    });
    const { doc } = view.state;
    try {
      vi.spyOn(view, "moveVertically").mockImplementation((_range, forward) =>
        EditorSelection.cursor(doc.line(forward ? 3 : 1).from + 4),
      );
      view.dispatch({ selection: { anchor: 4 } });
      key(view, "j");
      expect(view.state.selection.main.head).toBe(doc.line(2).from + (middle ? 4 : 0));
      key(view, "j");
      expect(view.state.selection.main.head).toBe(doc.line(3).from + 4);
      key(view, "k");
      expect(view.state.selection.main.head).toBe(doc.line(2).from + (middle ? 4 : 0));
    } finally {
      view.destroy();
    }
  });

  it("counts a folded range as one line in both directions", () => {
    const view = new EditorView({
      parent: document.body,
      doc: "first\nfn run() {\n    run();\n}\nafter\nlast",
      extensions: [codeFolding(), vimExtension()],
    });
    const { doc } = view.state;
    try {
      view.dispatch({ selection: { anchor: 2 }, effects: foldEffect.of({ from: doc.line(2).to, to: doc.line(4).to }) });
      key(view, "2");
      key(view, "j");
      expect(view.state.selection.main.head).toBe(doc.line(5).from + 2);
      key(view, "k");
      expect(view.state.selection.main.head).toBe(doc.line(2).from + 2);
      key(view, "k");
      expect(view.state.selection.main.head).toBe(2);
    } finally {
      view.destroy();
    }
  });

  it("dj deletes only two document lines across a block widget", () => {
    class Lens extends WidgetType {
      toDOM() {
        return document.createElement("div");
      }
      get estimatedHeight() {
        return 48;
      }
    }
    const lens = Decoration.widget({ widget: new Lens(), block: true, side: -1 }).range(4);
    const view = new EditorView({
      parent: document.body,
      doc: "one\ntwo\nthree",
      extensions: [EditorView.decorations.of(Decoration.set([lens])), vimExtension()],
    });
    try {
      vi.spyOn(view, "moveVertically").mockReturnValue(EditorSelection.cursor(8));
      key(view, "d");
      key(view, "j");
      expect(view.state.doc.toString()).toBe("three");
    } finally {
      view.destroy();
    }
  });
});

describe("Vim operators and the text they cover", () => {
  /** Runs `keys` with the cursor at `|` in `doc`; Insert mode types `Z` for each Z. */
  const run = (doc: string, keys: string, check: (view: EditorView) => void) => {
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: doc.replace("|", ""),
        selection: { anchor: doc.indexOf("|") },
        extensions: [vimExtension(), EditorState.allowMultipleSelections.of(true)],
      }),
    });
    const cm = getCM(view)!;
    try {
      for (const key of keys.match(/<[^>]+>|./g) ?? []) {
        if (key === "Z" && cm.state.vim?.insertMode) cm.replaceSelection(key);
        else Vim.handleKey(cm as never, key, "user");
      }
      check(view);
    } finally {
      view.destroy();
    }
  };

  // The document stays as it is and Vim stays in Normal mode.
  it.each([
    ...["dfq", "cfq", "dFq", "d2fo", ">fq", "gUfq", "d%", "c%", 'ci"', 'ca"', ">i'", "gUi`"].map((keys) => [
      keys,
      "one t|wo\nthree",
    ]),
    ["fqd;", "one t|wo\nthree"],
    ["fqd,", "one t|wo\nthree"],
    ...["dk", "ck", "d-", "gUk", ">k", "d3k"].map((keys) => [keys, "one t|wo\nthree"]),
    ...["dj", "cj", "d+", "gUj", ">j", "d3j"].map((keys) => [keys, "one two\nth|ree"]),
  ])("%s does nothing when its motion fails", (keys, doc) => {
    run(doc!, keys!, (view) => {
      expect(view.state.doc.toString()).toBe(doc!.replace("|", ""));
      expect(getCM(view)!.state.vim!.insertMode).toBeFalsy();
    });
  });

  it.each([
    ["dfe", "|one two", " two"],
    ["dfw", "one |two", "one o"],
    ["d%", "f|(a, b) c", "f c"],
    ['di"', '"a|b" c', '"" c'],
    ["dj", "a\nb|b\ncc\nd", "a\nd"],
    ["dk", "a\nb|b\ncc", "cc"],
  ])("%s still works when its motion succeeds", (keys, doc, expected) => {
    run(doc, keys, (view) => expect(view.state.doc.toString()).toBe(expected));
  });

  it(". repeats the last change, not a command whose motion failed", () => {
    run("|abc\nx", "xdfq.", (view) => expect(view.state.doc.toString()).toBe("c\nx"));
  });

  it.each([
    ["cfaZ<Esc>j.", "|xa\ntwo", "Z\ntwo"],
    ['ci"Z<Esc>j.', '|"a"\ntwo', '"Z"\ntwo'],
    // A macro stops at the failure, and so do its remaining repeats.
    ['qaci"Z<Esc>AZ<Esc>q0j@a', '|"a"\ntwo', '"Z"Z\ntwo'],
    // Failed while recording: the replayed change types nothing, and A types its own text.
    ["qacfbAZ<Esc>qj0@a", "|a\nxby", "aZ\nyZ"],
    ["qadfa~jq0k2@a", "|xab\nxac\nxxx", "B\nxac\nxxx"],
  ])("%s types and runs nothing after the failure", (keys, doc, expected) => {
    run(doc, keys, (view) => {
      expect(view.state.doc.toString()).toBe(expected);
      expect(getCM(view)!.state.vim!.insertMode).toBeFalsy();
    });
  });

  it("a mapping stops where a motion fails", () => {
    Vim.noremap("Q", 'ci"xD<Esc>', "normal");
    try {
      run("a|bc def", "Q", (view) => expect(view.state.doc.toString()).toBe("abc def"));
      run('a "|b" d', "Q", (view) => expect(view.state.doc.toString()).toBe('a "xD" d'));
      Vim.noremap("Q", "d/foo<CR>x", "normal");
      run("|abc def", "Q", (view) => expect(view.state.doc.toString()).toBe("abc def"));
      run("|abc foo", "Q", (view) => expect(view.state.doc.toString()).toBe("oo"));
      // A failure in :normal ends only its own keys.
      Vim.noremap("Q", ":normal dfqx<CR>x", "normal");
      run("|abc def", "Q", (view) => expect(view.state.doc.toString()).toBe("bc def"));
    } finally {
      Vim.unmap("Q", "normal");
    }
  });

  it.each([
    ['two\n"a"', 'two\n""'],
    ['"a"\ntwo', '""\ntwo'],
  ])("stays in Insert mode when only one of two cursors changes text", (doc, expected) => {
    run(`|${doc}`, "", (view) => {
      const second = EditorSelection.cursor(view.state.doc.line(2).from);
      view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), second]) });
      for (const key of 'ci"') Vim.multiSelectHandleKey(getCM(view) as never, key, "user");
      expect(view.state.doc.toString()).toBe(expected);
      expect(getCM(view)!.state.vim!.insertMode).toBe(true);
    });
  });

  it(". repeats the change that worked at one of two cursors", () => {
    run("|one\nxtwo xb", "", (view) => {
      const second = EditorSelection.cursor(view.state.doc.line(2).from);
      view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), second]) });
      for (const key of "dfx.") Vim.multiSelectHandleKey(getCM(view) as never, key, "user");
      expect(view.state.doc.toString()).toBe("one\nb");
    });
  });

  it.each([
    ["d_", "a\n  b|b\ncc", "a\ncc"],
    ["d2_", "a|a\nbb\ncc", "cc"],
    ["d+", "a|a\nbb\ncc", "cc"],
    ["d-", "aa\nb|b\ncc", "cc"],
    ["y_P", "aa\n  b|b", "aa\n  bb\n  bb"],
    ["c_Z", "aa\n  b|b\ncc", "aa\n  Z\ncc"],
    [">_", "a|a\nbb", "  aa\nbb"],
  ])("%s takes whole lines", (keys, doc, expected) => {
    run(doc, keys, (view) => expect(view.state.doc.toString()).toBe(expected));
  });

  it.each([
    ...["VcZ", "VsZ", "VCZ", "VSZ", "VRZ", "vcZ", "vCZ", "vSZ", "vRZ"].map((keys) => [
      keys,
      "a\n  b|b\ncc",
      keys === "vcZ" ? "a\n  bZ\ncc" : "a\n  Z\ncc",
    ]),
    ["VjcZ", "  a|a\nbb\ncc", "  Z\ncc"],
    ["VcZ", "a\n  b|b", "a\n  Z"],
    ["VcZ<Esc>jp", "a\n  b|b\ncc", "a\n  Z\ncc\n  bb"],
    ["Vjc<Esc>p", "a|a\n\ncc", "\naa\n\ncc"],
    ["VcZ<Esc>j.", "a|a\nbb\ncc", "Z\nZ\ncc"],
    ["<C-v>jlcZ", "|aab\nccd", "Zb\nZd"],
  ])("%s keeps the lines around the changed ones apart", (keys, doc, expected) => {
    run(doc!, keys!, (view) => expect(view.state.doc.toString()).toBe(expected));
  });
});

describe("line motions across editors", () => {
  const key = (view: EditorView, k: string) =>
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));

  it("continue into the host's neighbouring editor past the first or last line", () => {
    const moves: [number, number][] = [];
    const view = makeView([
      vimExtension(),
      adjacentEditor.of((direction, column) => (moves.push([direction, column]), true)),
    ]);
    // "one two\nthree": on line 1, `k` leaves upwards; `j` stays inside.
    view.dispatch({ selection: { anchor: 2 } });
    key(view, "k");
    key(view, "j");
    expect(view.state.selection.main.head).toBe(10);
    key(view, "ArrowDown");
    expect(moves).toEqual([
      [-1, 2],
      [1, 2],
    ]);
    view.destroy();
  });

  it("keep counts, operators and editors without a host inside the editor", () => {
    const moves: number[] = [];
    const view = makeView([vimExtension(), adjacentEditor.of((direction) => (moves.push(direction), true))]);
    view.dispatch({ selection: { anchor: 9 } });
    key(view, "2");
    key(view, "j");
    key(view, "d");
    key(view, "j");
    expect(moves).toEqual([]);
    view.destroy();

    const alone = makeView();
    alone.dispatch({ selection: { anchor: 9 } });
    key(alone, "j");
    expect(alone.state.selection.main.head).toBe(12);
    alone.destroy();
  });
});
