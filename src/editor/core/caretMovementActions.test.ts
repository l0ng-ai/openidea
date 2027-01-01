import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { indentService } from "@codemirror/language";
import { autocompletion, completionStatus, selectedCompletion, startCompletion } from "@codemirror/autocomplete";
import { _setFocusedCellEditor } from "@/editor/api";
import { matchActions } from "@/features/search/everywhere/model";
import { resolveActionId } from "@/features/vim/rc";
import { allActions, executeAction, getAction, registerAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { parseIdeaKeymap } from "@/platform/ideaKeymap";
import { installKeyboardDispatcher, normalizeBinding, PRESETS, useKeymap } from "@/platform/keymap";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { intellijWindows } from "@/platform/keymaps/intellij-windows";
import { useProject } from "@/platform/project";
import { registerEditorActions } from "./actions";
import { stickySelectionField, toggleStickySelection } from "./cm/stickySelection";
import { visibleGoalColumns } from "./cm/verticalMotion";

const ACTIONS = [
  ["editor.up", "EditorUp", "Move Caret Up"],
  ["editor.down", "EditorDown", "Move Caret Down"],
  ["editor.left", "EditorLeft", "Move Caret Left"],
  ["editor.right", "EditorRight", "Move Caret Right"],
  ["editor.lineStart", "EditorLineStart", "Move Caret to Line Start"],
  ["editor.lineEnd", "EditorLineEnd", "Move Caret to Line End"],
  ["editor.upWithSelection", "EditorUpWithSelection", "Move Caret Up with Selection"],
  ["editor.downWithSelection", "EditorDownWithSelection", "Move Caret Down with Selection"],
  ["editor.leftWithSelection", "EditorLeftWithSelection", "Move Caret Left with Selection"],
  ["editor.rightWithSelection", "EditorRightWithSelection", "Move Caret Right with Selection"],
  ["editor.lineStartWithSelection", "EditorLineStartWithSelection", "Move Caret to Line Start with Selection"],
  ["editor.lineEndWithSelection", "EditorLineEndWithSelection", "Move Caret to Line End with Selection"],
] as const;

const VISUAL_STUDIO_CARET_BINDINGS: Record<string, Record<string, string[]>> = {
  "visualstudio-macos": {
    "editor.leftWithSelection": ["Shift+Left", "Ctrl+Shift+Left"],
    "editor.rightWithSelection": ["Shift+Right", "Ctrl+Shift+Right"],
  },
  "visualstudio-windows": {
    "editor.leftWithSelection": ["Shift+Left", "Alt+Shift+Left"],
    "editor.rightWithSelection": ["Shift+Right", "Alt+Shift+Right"],
  },
  "resharper-macos": {
    "editor.leftWithSelection": ["Shift+Left", "Ctrl+Shift+Left"],
    "editor.rightWithSelection": ["Shift+Right", "Ctrl+Shift+Right"],
  },
  "resharper-windows": {
    "editor.leftWithSelection": ["Shift+Left", "Alt+Shift+Left"],
    "editor.rightWithSelection": ["Shift+Right", "Alt+Shift+Right"],
  },
};

const TEXT_ACTIONS = [
  ["editor.textStart", "EditorTextStart", "Move Caret to Text Start"],
  ["editor.textEnd", "EditorTextEnd", "Move Caret to Text End"],
  ["editor.textStartWithSelection", "EditorTextStartWithSelection", "Move Caret to Text Start with Selection"],
  ["editor.textEndWithSelection", "EditorTextEndWithSelection", "Move Caret to Text End with Selection"],
] as const;

let dispose: () => void;
let uninstall: (() => void) | null = null;
const views: EditorView[] = [];
const initialKeymap = useKeymap.getState();
const initialSettings = useProject.getState().settings;

function makeView(doc: string, anchor: number, head = anchor, readOnly = false, extra: Extension = []): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.range(anchor, head),
      extensions: [
        visibleGoalColumns,
        stickySelectionField,
        ...(readOnly ? [EditorState.readOnly.of(true)] : []),
        extra,
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

beforeEach(() => {
  dispose = registerEditorActions();
  useContextKeys.setState({ textEditorActive: true, editorTextFocus: true }, true);
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  dispose();
  _setFocusedCellEditor(null);
  while (views.length) {
    const v = views.pop()!;
    v.destroy();
    v.dom.remove();
  }
  useContextKeys.setState({}, true);
  useKeymap.setState({
    preset: initialKeymap.preset,
    overrides: initialKeymap.overrides,
    extensions: initialKeymap.extensions,
  });
  useProject.setState({ settings: initialSettings });
  _resetI18nForTests();
});

describe("Caret movement actions", () => {
  it("registers all 12 actions in Editor Actions and makes them discoverable in Find Action", () => {
    for (const [id, , title] of ACTIONS) {
      expect(getAction(id)).toMatchObject({ title, category: "Editor Actions" });
      expect(getAction(id)?.hidden).not.toBe(true);
    }
    const search = (query: string) =>
      matchActions(allActions(), query, { isEnabled: () => true, recent: [] }).map((item) => item.id);
    expect(search("Up")).toContain("editor.up");
    expect(search("Down")).toContain("editor.down");
    expect(search("Left")).toContain("editor.left");
    expect(search("Right")).toContain("editor.right");
    expect(search("Line Start")).toContain("editor.lineStart");
    expect(search("Line End")).toContain("editor.lineEnd");
    expect(search("Up with Selection")).toContain("editor.upWithSelection");
    expect(search("Down with Selection")).toContain("editor.downWithSelection");
    expect(search("Left with Selection")).toContain("editor.leftWithSelection");
    expect(search("Right with Selection")).toContain("editor.rightWithSelection");
    expect(search("Line Start with Selection")).toContain("editor.lineStartWithSelection");
    expect(search("Line End with Selection")).toContain("editor.lineEndWithSelection");
  });

  it("registers the text start / end actions in Editor Actions with IDEA ids and default shortcuts", () => {
    for (const [id, ideaId, title] of TEXT_ACTIONS) {
      expect(getAction(id)).toMatchObject({ title, category: "Editor Actions" });
      expect(getAction(id)?.hidden).not.toBe(true);
      expect(IDEA_ACTIONS[ideaId]).toBe(id);
      expect(resolveActionId(ideaId)).toBe(id);
    }
    for (const preset of [intellijMacos, intellijWindows]) {
      for (const [id] of TEXT_ACTIONS) expect(preset[id]).toEqual([]);
    }
  });

  it("moves the completion popup's selection while it is open (#7714)", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "a",
        selection: EditorSelection.cursor(1),
        extensions: [
          autocompletion({
            override: [() => ({ from: 0, options: [{ label: "alpha" }, { label: "apple" }, { label: "axis" }] })],
            activateOnTyping: false,
            interactionDelay: 0,
          }),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    _setFocusedCellEditor(view);
    startCompletion(view);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    expect(selectedCompletion(view.state)?.label).toBe("alpha");
    await executeAction("editor.down");
    expect(selectedCompletion(view.state)?.label).toBe("apple");
    await executeAction("editor.up");
    expect(selectedCompletion(view.state)?.label).toBe("alpha");
    expect(view.state.selection.main.head).toBe(1);
  });

  it("moves to the document start / end and extends the selection from its anchor", async () => {
    const view = makeView("alpha\n    beta\ngamma", 12); // "    be|ta"
    _setFocusedCellEditor(view);

    await executeAction("editor.textStartWithSelection");
    expect(view.state.selection.main).toMatchObject({ anchor: 12, head: 0 });

    await executeAction("editor.textEndWithSelection");
    expect(view.state.selection.main).toMatchObject({ anchor: 12, head: 20 });

    await executeAction("editor.textStart");
    expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 0 });

    await executeAction("editor.textEnd");
    expect(view.state.selection.main).toMatchObject({ anchor: 20, head: 20 });
  });

  it("leaves a single caret at the document boundary", async () => {
    const view = makeView("alpha\n    beta\ngamma", 12);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(12)], 1) });
    _setFocusedCellEditor(view);

    await executeAction("editor.textEnd");
    expect(view.state.selection.ranges).toHaveLength(1);
    expect(view.state.selection.main.head).toBe(20);
  });

  it("moves by a page, extending the selection when asked", async () => {
    const view = makeView("a\nb\nc", 0);
    _setFocusedCellEditor(view);
    // Without a layout a page is the whole document.
    await executeAction("editor.pageDown");
    const down = view.state.selection.main;
    expect(down.empty && down.head > 0).toBe(true);
    await executeAction("editor.pageUpWithSelection");
    expect(view.state.selection.main).toMatchObject({ anchor: down.head, head: 0 });
  });

  it("maps IDEA action ids for IdeaVim and imported keymaps with only intentional preset shortcuts", () => {
    for (const [id, ideaId] of ACTIONS) {
      expect(IDEA_ACTIONS[ideaId]).toBe(id);
      expect(resolveActionId(ideaId)).toBe(id);
      for (const [preset, keymap] of Object.entries(PRESETS)) {
        expect(keymap[id] ?? []).toEqual(VISUAL_STUDIO_CARET_BINDINGS[preset]?.[id] ?? []);
      }
    }

    const xml = `<keymap version="1" name="HomeRow" parent="VSCode (macOS)">
      <action id="EditorUp"><keyboard-shortcut first-keystroke="meta k"/></action>
      <action id="EditorDown"><keyboard-shortcut first-keystroke="meta j"/></action>
      <action id="EditorLeft"><keyboard-shortcut first-keystroke="control h"/></action>
      <action id="EditorRight"><keyboard-shortcut first-keystroke="control l"/></action>
      <action id="EditorLineStart"><keyboard-shortcut first-keystroke="meta h"/></action>
      <action id="EditorLineEnd"><keyboard-shortcut first-keystroke="meta l"/></action>
      <action id="EditorUpWithSelection"><keyboard-shortcut first-keystroke="shift meta k"/></action>
      <action id="EditorDownWithSelection"><keyboard-shortcut first-keystroke="shift meta j"/></action>
      <action id="EditorLeftWithSelection"><keyboard-shortcut first-keystroke="shift control h"/></action>
      <action id="EditorRightWithSelection"><keyboard-shortcut first-keystroke="shift control l"/></action>
      <action id="EditorLineStartWithSelection"><keyboard-shortcut first-keystroke="shift meta h"/></action>
      <action id="EditorLineEndWithSelection"><keyboard-shortcut first-keystroke="shift meta l"/></action>
    </keymap>`;
    const parsed = parseIdeaKeymap(xml);
    expect(parsed.unknownActions).toEqual([]);
    expect(parsed.overrides["editor.up"]).toEqual([normalizeBinding("Meta+K")]);
    expect(parsed.overrides["editor.lineStartWithSelection"]).toEqual([normalizeBinding("Meta+Shift+H")]);
    expect(parsed.overrides["editor.lineEndWithSelection"]).toEqual([normalizeBinding("Meta+Shift+L")]);
  });

  it("moves and selects with Up, Down, Left, Right, Line Start and Line End", async () => {
    const view = makeView("alpha\n    beta\ngamma", 12); // "    be|ta"
    _setFocusedCellEditor(view);

    await executeAction("editor.left");
    expect(view.state.selection.main).toMatchObject({ anchor: 11, head: 11 });

    await executeAction("editor.right");
    expect(view.state.selection.main).toMatchObject({ anchor: 12, head: 12 });

    await executeAction("editor.up");
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(1);

    await executeAction("editor.down");
    expect(view.state.selection.main).toMatchObject({ anchor: 12, head: 12 });

    // Smart Home enabled: first goes to indentation, second to column 0.
    useProject.setState({ settings: { ...initialSettings, editor: { smartKeys: { smartHome: true } } } });
    await executeAction("editor.lineStart");
    expect(view.state.selection.main).toMatchObject({ anchor: 10, head: 10 });
    await executeAction("editor.lineStart");
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 6 });

    await executeAction("editor.lineEnd");
    expect(view.state.selection.main).toMatchObject({ anchor: 14, head: 14 });

    // Smart Home disabled: goes straight to column 0.
    useProject.setState({ settings: { ...initialSettings, editor: { smartKeys: { smartHome: false } } } });
    await executeAction("editor.lineStart");
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 6 });

    await executeAction("editor.rightWithSelection");
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 7 });

    await executeAction("editor.lineEndWithSelection");
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 14 });

    await executeAction("editor.leftWithSelection");
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 13 });

    await executeAction("editor.lineStartWithSelection");
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 6 });

    await executeAction("editor.downWithSelection");
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3);
    expect(view.state.selection.main.anchor).toBe(6);

    await executeAction("editor.upWithSelection");
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 6 });
  });

  it("moves Line End to the indent of a blank line when the Smart Keys option is on", async () => {
    useProject.setState({ settings: { ...initialSettings, editor: { smartKeys: { endOnBlankLine: true } } } });
    const view = makeView(
      "a {\n\n}",
      4,
      4,
      false,
      indentService.of(() => 2),
    );
    _setFocusedCellEditor(view);
    await executeAction("editor.lineEndWithSelection");
    expect(view.state.doc.toString()).toBe("a {\n\n}");
    await executeAction("editor.lineEnd");
    expect(view.state.doc.toString()).toBe("a {\n  \n}");
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 6 });
  });

  it("extends the selection on plain moves while sticky selection is active", async () => {
    const view = makeView("first\n  second", 10); // "  se|cond"
    _setFocusedCellEditor(view);
    expect(toggleStickySelection(view)).toBe(true);

    await executeAction("editor.right");
    expect(view.state.selection.main).toMatchObject({ anchor: 10, head: 11 });

    await executeAction("editor.lineEnd");
    expect(view.state.selection.main).toMatchObject({ anchor: 10, head: 14 });

    await executeAction("editor.up");
    expect(view.state.selection.main.anchor).toBe(10);
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(1);
  });

  it("moves the caret on the focused diff pane (editable and read-only sides)", async () => {
    const editable = makeView("one\ntwo", 5); // "t|wo"
    const readonly = makeView("old\nnew", 5, 5, true);
    useContextKeys.setState({ diffEditorFocus: true }, true);

    editable.focus();
    await executeAction("editor.up");
    expect(editable.state.selection.main).toMatchObject({ anchor: 1, head: 1 });

    readonly.focus();
    await executeAction("editor.lineEnd");
    expect(readonly.state.selection.main).toMatchObject({ anchor: 7, head: 7 });
  });

  it("replaces preset chords and conflicting preset bindings when overridden in keymapOverrides", async () => {
    const view = makeView("line1\nline2", 8); // "li|ne2"
    _setFocusedCellEditor(view);

    const copyPath = vi.fn();
    const hideActive = vi.fn();
    const commit = vi.fn();
    const cutLineEnd = vi.fn();
    const cleanup = [
      registerAction({ id: "editor.copyPath", title: "Copy Path", run: copyPath }),
      registerAction({ id: "toolwindow.hideActive", title: "Hide Active", run: hideActive }),
      registerAction({ id: "vcs.commit", title: "Commit", run: commit }),
      registerAction({
        id: "code.cutLineEnd",
        title: "Cut Line End",
        keyWhen: "editorTextFocus || diffEditorFocus",
        run: cutLineEnd,
      }),
    ];

    try {
      uninstall = installKeyboardDispatcher(window);
      const press = (init: KeyboardEventInit) =>
        view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

      // VS Code (macOS): Meta+K starts chords (`Meta+K P` etc.), Meta+J is `toolwindow.hideActive`.
      useKeymap.setState({
        preset: "vscode-macos",
        overrides: {
          "editor.up": ["Meta+K"],
          "editor.down": ["Meta+J"],
        },
      });
      press({ key: "k", code: "KeyK", metaKey: true });
      await Promise.resolve();
      expect(view.state.selection.main).toMatchObject({ anchor: 2, head: 2 });
      expect(copyPath).not.toHaveBeenCalled();

      press({ key: "j", code: "KeyJ", metaKey: true });
      await Promise.resolve();
      expect(view.state.selection.main).toMatchObject({ anchor: 8, head: 8 });
      expect(hideActive).not.toHaveBeenCalled();

      // IntelliJ (macOS): Meta+K is `vcs.commit` (listed after `editor.up`), Ctrl+K has `keyWhen`.
      useKeymap.setState({
        preset: "intellij-macos",
        overrides: {
          "editor.up": ["Meta+K", "Ctrl+K"],
        },
      });
      press({ key: "k", code: "KeyK", metaKey: true });
      await Promise.resolve();
      expect(view.state.selection.main).toMatchObject({ anchor: 2, head: 2 });
      expect(commit).not.toHaveBeenCalled();

      // Move back down, then test overriding a keyWhen-gated preset shortcut (`Ctrl+K`).
      await executeAction("editor.down");
      press({ key: "k", code: "KeyK", ctrlKey: true });
      await Promise.resolve();
      expect(view.state.selection.main).toMatchObject({ anchor: 2, head: 2 });
      expect(cutLineEnd).not.toHaveBeenCalled();
    } finally {
      for (const fn of cleanup) fn();
    }
  });

  it("registers Page Down / Page Up with IDEA ids and pages through a long document", async () => {
    for (const [id, ideaId, title] of [
      ["editor.pageDown", "EditorPageDown", "Page Down"],
      ["editor.pageUp", "EditorPageUp", "Page Up"],
    ] as const) {
      expect(getAction(id)).toMatchObject({ title, category: "Editor Actions" });
      expect(getAction(id)?.hidden).not.toBe(true);
      expect(IDEA_ACTIONS[ideaId]).toBe(id);
      expect(resolveActionId(ideaId)).toBe(id);
    }
    const doc = Array.from({ length: 400 }, (_, index) => `line ${index}`).join("\n");
    const view = makeView(doc, 0);
    _setFocusedCellEditor(view);
    const start = view.state.selection.main.head;
    await executeAction("editor.pageDown");
    const first = view.state.selection.main.head;
    expect(first).toBeGreaterThan(start);
    await executeAction("editor.pageDown");
    const second = view.state.selection.main.head;
    expect(second).toBeGreaterThan(first);
    await executeAction("editor.pageUp");
    expect(view.state.selection.main.head).toBeLessThan(second);
    for (let page = 0; page < 100 && view.state.selection.main.head < doc.length; page++) {
      // oxlint-disable-next-line no-await-in-loop -- each page starts from the previous page's caret
      await executeAction("editor.pageDown");
    }
    expect(view.state.selection.main.head).toBe(doc.length);
  });

  it.each([
    ["en", "Move Caret Up", "Move Caret to Line Start with Selection"],
    ["zh", "将光标向上移动", "将光标移至行首并选择"],
    ["zh-TW", "將游標向上移動", "將游標移至行首並選擇"],
  ])("has searchable %s titles", async (locale, upTitle, lineStartSelTitle) => {
    await setLocale(locale);
    expect(getAction("editor.up")?.title).toBe(upTitle);
    expect(getAction("editor.lineStartWithSelection")?.title).toBe(lineStartSelTitle);
  });
});
