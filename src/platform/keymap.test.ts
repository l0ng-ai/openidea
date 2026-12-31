import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dispatchForwardedKey,
  defaultPreset,
  bindingsFor,
  effectiveBindings,
  FORWARDABLE_ACTIONS,
  formatBinding,
  installKeyboardDispatcher,
  isAltGrTyping,
  isModifiedCharacter,
  isFindStroke,
  isValidBinding,
  letterOf,
  limitKeyActions,
  normalizeBinding,
  parseDoubleModifier,
  PRESETS,
  presetBindings,
  registerExtensionBindings,
  registerMenuShortcuts,
  shortcutLabel,
  strokeOf,
  useKeymap,
  withBindings,
} from "./keymap";
import { executeAction, registerAction } from "./actions";
import { clearContext, setContext } from "./context";
import { usePlatform } from "./platformInfo";
import { TEXT_WHEN } from "@/editor/core/actions";

describe("keymap", () => {
  it("normalizes modifier order and case", () => {
    expect(normalizeBinding("Shift+Meta+o")).toBe("Shift+Meta+O");
    expect(normalizeBinding("meta+K  meta+c")).toBe("Meta+K Meta+C");
  });

  it("reads a plugin's key names the way a keystroke is spelled", () => {
    // A plugin names keys by event code because that is what survives a layout; the dispatcher
    // compares the character typed. Without the translation `Ctrl+Backslash` never matched the
    // press, so the binding looked like it was being dropped as already-taken.
    const initial = useKeymap.getState();
    const dispose = registerExtensionBindings("plugin.acme.go", ["Meta+Shift+Backslash"]);
    expect(bindingsFor("plugin.acme.go")).toEqual(["Meta+Shift+\\"]);
    expect(effectiveBindings()).toContainEqual(["Shift+Meta+\\", "plugin.acme.go"]);
    dispose();
    expect(bindingsFor("plugin.acme.go")).toEqual([]);
    useKeymap.setState({ overrides: initial.overrides, extensions: initial.extensions });
  });

  it("serves the effective pairs from cache until the keymap changes", () => {
    const initial = useKeymap.getState();
    useKeymap.setState({ overrides: { "t.cached": ["Meta+K"] } });
    const first = effectiveBindings();
    expect(effectiveBindings()).toBe(first);
    expect(first).toContainEqual(["Meta+K", "t.cached"]);
    useKeymap.setState({ overrides: { "t.cached": ["Meta+L"] } });
    const second = effectiveBindings();
    expect(second).not.toBe(first);
    expect(second).toContainEqual(["Meta+L", "t.cached"]);
    useKeymap.setState({ overrides: initial.overrides, extensions: initial.extensions });
  });

  it("uses platform defaults consistently and preserves explicit Linux middle bindings", () => {
    const keymap = useKeymap.getState();
    const platform = usePlatform.getState();
    const id = "editor.createRectangularSelectionOnMouseDrag";
    try {
      useKeymap.setState({ preset: "intellij-windows", overrides: {}, extensions: {} });
      usePlatform.setState({ os: "windows" });
      const windows = effectiveBindings();
      expect(bindingsFor(id)).toEqual(["Alt+Button1", "Button2"]);
      expect(windows).toContainEqual(["Button2", id]);

      usePlatform.setState({ os: "linux" });
      expect(effectiveBindings()).not.toBe(windows);
      expect(effectiveBindings()).not.toContainEqual(["Button2", id]);
      expect(bindingsFor(id)).toEqual(["Alt+Button1"]);
      expect(presetBindings("intellij-windows", id)).toEqual(["Alt+Button1"]);
      const overrides = withBindings({ preset: "intellij-windows", overrides: {} }, id, ["Alt+Button1", "Button2"]);
      expect(overrides[id]).toEqual(["Alt+Button1", "Button2"]);
      useKeymap.setState({ overrides });
      expect(bindingsFor(id)).toEqual(["Alt+Button1", "Button2"]);
      expect(effectiveBindings()).toContainEqual(["Button2", id]);
      useKeymap.setState({ overrides: { [id]: [] } });
      expect(bindingsFor(id)).toEqual([]);
      useKeymap.setState({ overrides: {} });
      expect(bindingsFor(id)).toEqual(["Alt+Button1"]);
    } finally {
      useKeymap.setState(keymap);
      usePlatform.setState(platform);
    }
  });

  it("formats macOS style", () => {
    expect(formatBinding("Meta+Shift+O")).toBe("⇧⌘O");
    expect(formatBinding("Alt+Enter")).toBe("⌥↵");
    expect(formatBinding("Shift Shift")).toBe("⇧⇧");
  });

  it("labels numeric-keypad operators", () => {
    expect(formatBinding("Meta+Shift+NumpadDivide", true)).toBe("⇧⌘NumPad /");
    expect(formatBinding("Ctrl+NumpadSubtract", false)).toBe("Ctrl+NumPad -");
  });

  it("names letters by the character typed, so AZERTY's Ctrl+Z is not Ctrl+W", () => {
    // AZERTY: the key typing "z" is physically KeyW.
    expect(letterOf({ code: "KeyW", key: "z", altKey: false })).toBe("Z");
    expect(letterOf({ code: "KeyF", key: "ƒ", altKey: true })).toBe("F");
    expect(letterOf({ code: "Digit1", key: "1", altKey: false })).toBeNull();
    expect(strokeOf({ code: "KeyW", key: "z", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBe(
      "Ctrl+Z",
    );
    expect(strokeOf({ code: "KeyW", key: "Z", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true })).toBe(
      "Ctrl+Shift+Z",
    );
  });

  it("names unshifted punctuation by the character typed, so AZERTY's Cmd+Comma is not Cmd+M", () => {
    // French AZERTY: the comma is on physical KeyM and the colon on physical Comma.
    expect(strokeOf({ code: "KeyM", key: ",", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(
      "Meta+,",
    );
    expect(strokeOf({ code: "Comma", key: ":", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(
      "Meta+:",
    );
    // QWERTY is unchanged: the physical code and the typed character agree.
    expect(strokeOf({ code: "Comma", key: ",", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(
      "Meta+,",
    );
    // Shift-held punctuation keeps the physical key, matching presets written `Meta+Shift+]`.
    expect(
      strokeOf({ code: "BracketRight", key: "}", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }),
    ).toBe("Shift+Meta+]");
    // Letters and digits keep their names: AZERTY's M sits on physical Semicolon, with or
    // without Shift, and its unshifted digit row types symbols (`&` on Digit1).
    expect(
      strokeOf({ code: "Semicolon", key: "M", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }),
    ).toBe("Shift+Meta+M");
    expect(strokeOf({ code: "Digit1", key: "&", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(
      "Meta+1",
    );
    // Non-Latin layouts keep the physical key: Russian Ctrl+С is still Ctrl+C.
    expect(strokeOf({ code: "KeyC", key: "с", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBe(
      "Ctrl+C",
    );
    expect(strokeOf({ code: "Comma", key: "б", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBe(
      "Ctrl+,",
    );
    // Alt (⌥ on macOS, AltGr) keeps the physical key: it types symbols.
    expect(strokeOf({ code: "KeyM", key: "µ", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBe(
      "Alt+M",
    );
    // Space and the keypad keep their names.
    expect(strokeOf({ code: "Space", key: " ", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(
      "Meta+Space",
    );
    expect(strokeOf({ code: "Numpad3", key: "3", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(
      "Meta+3",
    );
    expect(
      strokeOf({ code: "NumpadAdd", key: "+", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }),
    ).toBe("Meta+NumpadAdd");
  });

  it("uses physical key codes", () => {
    expect(strokeOf({ code: "KeyF", key: "ƒ", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBe(
      "Alt+F",
    );
    expect(
      strokeOf({ code: "ShiftLeft", key: "Shift", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true }),
    ).toBeNull();
  });

  describe("dispatcher", () => {
    let uninstall = () => {};
    afterEach(() => uninstall());

    it.each(Object.keys(PRESETS))("keeps the effective Jump to Source defaults in %s", (preset) => {
      const initial = useKeymap.getState();
      try {
        useKeymap.setState({ preset, overrides: {} });
        const keys = (id: string) =>
          effectiveBindings()
            .filter(([, action]) => action === id)
            .map(([b]) => b);
        const defaults: Record<string, string[]> = {
          "eclipse-macos": ["F3"],
          "eclipse-windows": ["F12", "Ctrl+Shift+E"],
          "vscode-macos": [],
          "vscode-windows": [],
        };
        const common = defaults[preset] ?? (preset.endsWith("macos") ? ["F4", "Meta+Down"] : ["F4"]);
        expect(keys("view.jumpToSource")).toEqual([]);
        expect(keys("debug.memory.jumpToSource")).toEqual([]);
        expect(keys("project.open")).toEqual(preset === "vscode-macos" ? ["Meta+Down"] : common);
        for (const id of ["debug.jumpToSource", "diff.jumpToSource", "find.popup.openResult"]) {
          expect(keys(id), id).toEqual(common);
        }
        expect(keys("docker.jumpToSource")).toEqual([]);
        expect(bindingsFor("docker.jumpToSource")).toEqual([]);
      } finally {
        useKeymap.setState(initial);
      }
    });

    it("preserves project-wide custom shortcuts without letting a detached shared key steal focus", () => {
      const initial = useKeymap.getState();
      const id = "docker.jumpToSource";
      const run = vi.fn();
      const dispose = registerAction({
        id,
        title: "Docker",
        when: "projectOpen",
        sharedKeyWhen: "servicesViewFocus",
        run,
      });
      const press = (key: string) => window.dispatchEvent(new KeyboardEvent("keydown", { code: key, key }));
      try {
        setContext("projectOpen", true);
        useKeymap.setState({ preset: "intellij-windows", overrides: { [id]: ["F4", "F13"] } });
        uninstall = installKeyboardDispatcher(window);
        press("F4");
        expect(run).not.toHaveBeenCalled();
        press("F13");
        expect(run).toHaveBeenCalledOnce();
        useKeymap.setState({ overrides: { "view.jumpToSource": ["F13"] } });
        press("F13");
        expect(run).toHaveBeenCalledOnce();
        setContext("servicesViewFocus", true);
        press("F13");
        expect(run).toHaveBeenCalledTimes(2);
      } finally {
        clearContext("servicesViewFocus");
        clearContext("projectOpen");
        dispose();
        useKeymap.setState(initial);
      }
    });

    it("dispatches inherited shortcuts to the focused child with override priority", () => {
      const initial = useKeymap.getState();
      const parent = vi.fn();
      const project = vi.fn();
      const diff = vi.fn();
      const breakpoint = vi.fn();
      const dispose = [
        registerAction({ id: "view.jumpToSource", title: "Parent", run: parent }),
        registerAction({ id: "project.open", title: "Project", when: "projectViewFocus", run: project }),
        registerAction({ id: "diff.jumpToSource", title: "Diff", when: "diffEditorFocus", run: diff }),
        registerAction({ id: "debug.toggleBreakpoint", title: "Breakpoint", keyWhen: "!popupOpen", run: breakpoint }),
      ];
      const overrides = { "view.jumpToSource": ["Ctrl+F8", "Ctrl+K Ctrl+I", "Alt+Button2"] };
      const press = (code: string) =>
        window.dispatchEvent(new KeyboardEvent("keydown", { code, key: code, ctrlKey: true }));
      try {
        useKeymap.setState({ preset: "intellij-windows", overrides });
        uninstall = installKeyboardDispatcher(window);
        expect(effectiveBindings()).toContainEqual(["Alt+Button2", "project.open"]);
        expect(effectiveBindings()).not.toContainEqual(["F4", "project.open"]);
        setContext("projectViewFocus", true);
        press("F8");
        expect(project).toHaveBeenCalledOnce();
        expect(breakpoint).not.toHaveBeenCalled();
        clearContext("projectViewFocus");
        setContext("diffEditorFocus", true);
        press("KeyK");
        press("KeyI");
        expect(diff).toHaveBeenCalledOnce();
        useKeymap.setState({ overrides: { ...overrides, "diff.jumpToSource": [] } });
        press("F8");
        expect(diff).toHaveBeenCalledOnce();
        expect(breakpoint).toHaveBeenCalledOnce();
        expect(parent).not.toHaveBeenCalled();
      } finally {
        clearContext("projectViewFocus");
        clearContext("diffEditorFocus");
        dispose.forEach((fn) => fn());
        useKeymap.setState(initial);
      }
    });

    it("moves Show Diff to its new shortcut in every view (#13633)", () => {
      const initial = useKeymap.getState();
      const diff = vi.fn();
      const duplicates = vi.fn();
      const dispose = [
        registerAction({
          id: "vcs.showDiff",
          title: "Show Diff",
          keyWhen: "!vcsLogChangesFocus",
          sharedKeyWhen: "!editorTextFocus && !vcsLogChangesFocus",
          run: diff,
        }),
        registerAction({
          id: "analysis.duplicates.showDiff",
          title: "Show Diff",
          when: "activeToolWindow == 'duplicates'",
          keyWhen: "activeToolWindow == 'duplicates'",
          run: duplicates,
        }),
      ];
      const press = (code: string) =>
        window.dispatchEvent(new KeyboardEvent("keydown", { code, key: code, ctrlKey: true }));
      try {
        useKeymap.setState({ preset: "intellij-windows", overrides: {} });
        uninstall = installKeyboardDispatcher(window);
        setContext("editorTextFocus", true);
        press("KeyD");
        expect(diff).not.toHaveBeenCalled();

        useKeymap.setState({ overrides: { "vcs.showDiff": ["Ctrl+F8"] } });
        for (const id of ["vcs.showDiff", "vcs.log.changes.showDiff", "diff.dirs.showDiff"])
          expect(shortcutLabel(id)).toBe(formatBinding("Ctrl+F8"));
        press("F8");
        expect(diff).toHaveBeenCalledOnce();
        setContext("editorTextFocus", false);
        setContext("activeToolWindow", "duplicates");
        press("F8");
        expect(duplicates).toHaveBeenCalledOnce();
        expect(diff).toHaveBeenCalledOnce();
        press("KeyD");
        expect(duplicates).toHaveBeenCalledOnce();
      } finally {
        clearContext("editorTextFocus");
        clearContext("activeToolWindow");
        dispose.forEach((fn) => fn());
        useKeymap.setState(initial);
      }
    });

    it("leaves a shortcut shared with an editor action to it while an editor has the focus (#14939)", () => {
      const initial = useKeymap.getState();
      const diff = vi.fn();
      const source = vi.fn();
      const deleteLine = vi.fn();
      const dispose = [
        registerAction({
          id: "vcs.showDiff",
          title: "Show Diff",
          keyWhen: "!vcsLogChangesFocus",
          sharedKeyWhen: "!editorTextFocus && !vcsLogChangesFocus",
          run: diff,
        }),
        registerAction({
          id: "docker.jumpToSource",
          title: "Jump to Source",
          sharedKeyWhen: "servicesViewFocus",
          run: source,
        }),
        registerAction({ id: "code.deleteLine", title: "Delete Line", when: "editorTextFocus", run: deleteLine }),
      ];
      const press = (code: string) =>
        window.dispatchEvent(new KeyboardEvent("keydown", { code, key: code, ctrlKey: true }));
      try {
        useKeymap.setState({ preset: "intellij-windows" });
        uninstall = installKeyboardDispatcher(window);
        for (const [id, run] of [
          ["vcs.showDiff", diff],
          ["docker.jumpToSource", source],
        ] as const) {
          // Both keys set by the user, in either order, or the editor action's own Ctrl+Y.
          for (const [code, overrides] of [
            ["F8", { "code.deleteLine": ["Ctrl+F8"], [id]: ["Ctrl+F8"] }],
            ["F8", { [id]: ["Ctrl+F8"], "code.deleteLine": ["Ctrl+F8"] }],
            ["KeyY", { [id]: ["Ctrl+Y"] }],
          ] as [string, Record<string, string[]>][]) {
            vi.clearAllMocks();
            useKeymap.setState({ overrides });
            setContext("editorTextFocus", true);
            press(code);
            expect(deleteLine).toHaveBeenCalledOnce();
            expect(run).not.toHaveBeenCalled();
            setContext("editorTextFocus", false);
            press(code);
            expect(deleteLine).toHaveBeenCalledOnce();
            expect(run).toHaveBeenCalledOnce();
          }
        }
      } finally {
        clearContext("editorTextFocus");
        dispose.forEach((fn) => fn());
        useKeymap.setState(initial);
      }
    });

    it("runs bound actions and chords", async () => {
      const single = vi.fn();
      const chord = vi.fn();
      registerAction({ id: "t.single", title: "single", run: single });
      registerAction({ id: "t.chord", title: "chord", run: chord });
      useKeymap.setState({ overrides: { "t.single": ["Meta+J"], "t.chord": ["Meta+K Meta+C"] } });
      uninstall = installKeyboardDispatcher(window);
      const press = (code: string, init: KeyboardEventInit) =>
        window.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true, ...init }));
      press("KeyJ", { key: "j", metaKey: true });
      press("KeyK", { key: "k", metaKey: true });
      press("KeyC", { key: "c", metaKey: true });
      await Promise.resolve();
      expect(single).toHaveBeenCalledOnce();
      expect(chord).toHaveBeenCalledOnce();
    });

    it("finishes a chord whose second stroke still holds the first stroke's modifiers", async () => {
      const push = vi.fn();
      const comment = vi.fn();
      const commentHeld = vi.fn();
      registerAction({ id: "t.push", title: "push", run: push });
      registerAction({ id: "t.comment", title: "comment", run: comment });
      registerAction({ id: "t.commentHeld", title: "commentHeld", run: commentHeld });
      useKeymap.setState({
        overrides: { "t.push": ["Ctrl+Shift+G U"], "t.comment": ["Ctrl+K C"], "t.commentHeld": ["Ctrl+K Ctrl+C"] },
      });
      uninstall = installKeyboardDispatcher(window);
      const press = (init: KeyboardEventInit) =>
        window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
      // Released, Shift still down, or Ctrl+Shift still down: all finish the chord.
      for (const held of [{}, { shiftKey: true }, { ctrlKey: true, shiftKey: true }]) {
        press({ key: "G", code: "KeyG", ctrlKey: true, shiftKey: true });
        press({ key: held.shiftKey ? "U" : "u", code: "KeyU", ...held });
      }
      // A binding that names the held modifier itself wins over the relaxed match.
      press({ key: "k", code: "KeyK", ctrlKey: true });
      press({ key: "c", code: "KeyC", ctrlKey: true });
      press({ key: "k", code: "KeyK", ctrlKey: true });
      press({ key: "c", code: "KeyC" });
      // A modifier the first stroke did not hold still counts.
      press({ key: "G", code: "KeyG", ctrlKey: true, shiftKey: true });
      press({ key: "u", code: "KeyU", altKey: true });
      await Promise.resolve();
      expect(push).toHaveBeenCalledTimes(3);
      expect(commentHeld).toHaveBeenCalledOnce();
      expect(comment).toHaveBeenCalledOnce();
    });

    it("dispatches an unshifted punctuation shortcut by the layout character", async () => {
      const run = vi.fn();
      registerAction({ id: "t.punct", title: "punct", run });
      useKeymap.setState({ overrides: { "t.punct": ["Meta+:"] } });
      uninstall = installKeyboardDispatcher(window);
      // AZERTY: the colon sits on physical Comma.
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Comma", key: ":", metaKey: true, bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      expect(run).toHaveBeenCalledOnce();
    });

    it("runs only safe actions from keys a plugin frame without ide.commands passes on", async () => {
      const run = vi.fn();
      const save = vi.fn();
      const findAction = vi.fn();
      const maximizeSplit = vi.fn();
      registerAction({ id: "run.runSelected", title: "run", run });
      registerAction({ id: "file.save", title: "save", run: save });
      registerAction({ id: "navigate.findAction", title: "find action", run: findAction });
      registerAction({ id: "editor.maximizeInSplit", title: "maximize split", run: maximizeSplit });
      useKeymap.setState({
        overrides: {
          "run.runSelected": ["Shift+F10"],
          "file.save": ["Meta+S"],
          "navigate.findAction": ["Meta+Shift+A"],
          "editor.maximizeInSplit": ["Ctrl+D"],
        },
      });
      uninstall = installKeyboardDispatcher(window);
      const frame = document.body.appendChild(document.createElement("iframe"));
      dispatchForwardedKey(frame, { key: "F10", code: "F10", shiftKey: true });
      dispatchForwardedKey(frame, { key: "s", code: "KeyS", metaKey: true });
      dispatchForwardedKey(frame, { key: "A", code: "KeyA", metaKey: true, shiftKey: true });
      dispatchForwardedKey(frame, { key: "d", code: "KeyD", ctrlKey: true });
      await Promise.resolve();
      expect(run).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledOnce();
      expect(findAction).toHaveBeenCalledOnce();
      expect(maximizeSplit).toHaveBeenCalledOnce();
      // The same key pressed by the user still runs it.
      frame.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", code: "F10", shiftKey: true, bubbles: true }));
      await Promise.resolve();
      expect(run).toHaveBeenCalledOnce();
      frame.remove();
    });

    it("runs any bound action from keys a plugin frame passes on when the plugin may run IDE actions", async () => {
      const run = vi.fn();
      registerAction({ id: "run.runSelected", title: "run", run });
      useKeymap.setState({ overrides: { "run.runSelected": ["Shift+F10"] } });
      uninstall = installKeyboardDispatcher(window);
      const frame = document.body.appendChild(document.createElement("iframe"));
      dispatchForwardedKey(frame, { key: "F10", code: "F10", shiftKey: true }, true);
      await Promise.resolve();
      expect(run).toHaveBeenCalledOnce();
      frame.remove();
    });

    it.each([
      "view.toggleTheme",
      "view.quickSwitchScheme",
      "view.toggleStatusBarWidget",
      "view.zoomIn",
      "window.new",
      "window.mergeAllWindows",
      "window.closeOtherTabs",
      "window.toggleFullScreen",
      "navigate.toggleBookmark",
      "navigate.toggleBookmark3",
      "navigate.toggleBookmarkWithMnemonic",
      "toolwindow.terminal",
      "toolwindow.closeContent",
    ])("does not run %s from a key a plugin frame without ide.commands passes on", async (id) => {
      expect(FORWARDABLE_ACTIONS.has(id)).toBe(false);
      const run = vi.fn();
      const dispose = registerAction({ id, title: id, run });
      useKeymap.setState({ overrides: { [id]: ["Meta+Alt+Shift+F12"] } });
      uninstall = installKeyboardDispatcher(window);
      const frame = document.body.appendChild(document.createElement("iframe"));
      try {
        dispatchForwardedKey(frame, { key: "F12", code: "F12", metaKey: true, altKey: true, shiftKey: true });
        await Promise.resolve();
        expect(run).not.toHaveBeenCalled();
      } finally {
        frame.remove();
        dispose();
      }
    });

    it("lets a plugin frame without ide.commands toggle its enclosing or own plugin tool window, but not another plugin's", async () => {
      const ownWindow = vi.fn();
      const ownSibling = vi.fn();
      const otherPluginWindow = vi.fn();
      const ownCommand = vi.fn();
      const disposers = [
        registerAction({ id: "toolwindow.plugin.acme.k8s.explorer", title: "Kubernetes", run: ownWindow }),
        registerAction({ id: "toolwindow.plugin.acme.k8s.cluster", title: "Cluster", run: ownSibling }),
        registerAction({ id: "toolwindow.plugin.other.ext.panel", title: "Other", run: otherPluginWindow }),
        registerAction({ id: "plugin.acme.k8s.sync", title: "Sync", run: ownCommand }),
      ];
      useKeymap.setState({
        overrides: {
          "toolwindow.plugin.acme.k8s.explorer": ["Meta+4"],
          "toolwindow.plugin.acme.k8s.cluster": ["Meta+5"],
          "toolwindow.plugin.other.ext.panel": ["Meta+6"],
          "plugin.acme.k8s.sync": ["Meta+7"],
        },
      });
      uninstall = installKeyboardDispatcher(window);
      const pane = document.body.appendChild(document.createElement("section"));
      pane.setAttribute("data-toolwindow", "plugin.acme.k8s.explorer");
      const frame = pane.appendChild(document.createElement("iframe"));
      frame.setAttribute("data-plugin-webview", "acme.k8s");
      try {
        dispatchForwardedKey(frame, { key: "4", code: "Digit4", metaKey: true });
        dispatchForwardedKey(frame, { key: "5", code: "Digit5", metaKey: true });
        dispatchForwardedKey(frame, { key: "6", code: "Digit6", metaKey: true });
        dispatchForwardedKey(frame, { key: "7", code: "Digit7", metaKey: true });
        await Promise.resolve();
        expect(ownWindow).toHaveBeenCalledOnce();
        expect(ownSibling).toHaveBeenCalledOnce();
        expect(otherPluginWindow).not.toHaveBeenCalled();
        expect(ownCommand).not.toHaveBeenCalled();
      } finally {
        pane.remove();
        for (const dispose of disposers) dispose();
      }
    });

    it("lets passed-on keys run only actions the app registers, by exact id", () => {
      const root = import.meta.dirname.replace(/[\\/]platform$/, "");
      const sources: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = `${dir}/${entry.name}`;
          if (entry.isDirectory()) {
            if (entry.name !== "__tests__" && path !== `${root}/platform/keymaps`) walk(path);
          } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
            if (!path.endsWith("/platform/keymap.ts") && !path.endsWith("/bindings.ts")) sources.push(path);
          }
        }
      };
      walk(root);
      const text = sources.map((p) => readFileSync(p, "utf8")).join("\n");
      // Ids registered from a template, e.g. `navigate.gotoBookmark${d}`; a bare `prefix.${…}` proves nothing.
      const templated = [...text.matchAll(/`([a-z]+\.[A-Za-z]+)\$\{/g)].map((m) => m[1]!);
      const unregistered = [...FORWARDABLE_ACTIONS].filter(
        (id) =>
          !text.includes(`"${id}"`) && !templated.some((prefix) => new RegExp(`^${prefix}[A-Za-z0-9]+$`).test(id)),
      );
      expect(sources.length).toBeGreaterThan(100);
      expect(unregistered).toEqual([]);
    });

    it("does not let a key a plugin frame passes on start a chord the user then finishes", async () => {
      const chord = vi.fn();
      registerAction({ id: "t.chord", title: "chord", run: chord });
      useKeymap.setState({ overrides: { "t.chord": ["Meta+K Meta+C"] } });
      uninstall = installKeyboardDispatcher(window);
      const frame = document.body.appendChild(document.createElement("iframe"));
      dispatchForwardedKey(frame, { key: "k", code: "KeyK", metaKey: true });
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "c", code: "KeyC", metaKey: true, bubbles: true }));
      await Promise.resolve();
      expect(chord).not.toHaveBeenCalled();
      frame.remove();
    });

    it("respects when clauses", async () => {
      const run = vi.fn();
      registerAction({ id: "t.gated", title: "gated", when: "never", run });
      useKeymap.setState({ overrides: { "t.gated": ["Meta+G"] } });
      uninstall = installKeyboardDispatcher(window);
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyG", key: "g", metaKey: true }));
      await Promise.resolve();
      expect(run).not.toHaveBeenCalled();
    });

    it("applies keyWhen to shortcuts only", async () => {
      const run = vi.fn();
      registerAction({ id: "t.keyGated", title: "keyGated", keyWhen: "never", run });
      useKeymap.setState({ overrides: { "t.keyGated": ["Meta+H"] } });
      uninstall = installKeyboardDispatcher(window);
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyH", key: "h", metaKey: true }));
      await Promise.resolve();
      expect(run).not.toHaveBeenCalled();
      expect(await executeAction("t.keyGated")).toBe(true);
      expect(run).toHaveBeenCalledOnce();
    });

    it("prefers a matching keyWhen over a keyWhenless action sharing the stroke", async () => {
      const specific = vi.fn();
      const general = vi.fn();
      // Insertion order (later wins) puts the keyWhenless action first.
      registerAction({ id: "t.keyWhenMatch", title: "specific", keyWhen: "projectViewFocus", run: specific });
      registerAction({ id: "t.keyWhenless", title: "general", run: general });
      useKeymap.setState({ overrides: { "t.keyWhenMatch": ["Meta+J"], "t.keyWhenless": ["Meta+J"] } });
      setContext("projectViewFocus", true);
      uninstall = installKeyboardDispatcher(window);
      try {
        window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyJ", key: "j", metaKey: true }));
        await Promise.resolve();
        expect(specific).toHaveBeenCalledOnce();
        expect(general).not.toHaveBeenCalled();
      } finally {
        clearContext("projectViewFocus");
      }
    });

    it("moves lists and text fields with a rebound caret key when no text editor takes it (#7714)", async () => {
      registerAction({ id: "editor.down", title: "down", when: "editorTextFocus", run: vi.fn() });
      registerAction({ id: "editor.left", title: "left", when: "editorTextFocus", run: vi.fn() });
      registerAction({ id: "editor.lineStartWithSelection", title: "home", when: "editorTextFocus", run: vi.fn() });
      useKeymap.setState({
        overrides: {
          "editor.down": ["Meta+J"],
          "editor.left": ["Ctrl+H"],
          "editor.lineStartWithSelection": ["Meta+Shift+H"],
        },
      });
      uninstall = installKeyboardDispatcher(window);
      const list = document.createElement("div");
      list.tabIndex = 0;
      const keys: string[] = [];
      list.addEventListener("keydown", (e) => {
        keys.push(`${e.shiftKey ? "Shift+" : ""}${e.key}`);
        if (e.key === "ArrowDown") e.preventDefault();
      });
      const field = document.createElement("input");
      field.value = "hello";
      document.body.append(list, field);
      try {
        const j = new KeyboardEvent("keydown", {
          key: "j",
          code: "KeyJ",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        });
        list.dispatchEvent(j);
        expect(keys).toEqual(["ArrowDown"]);
        expect(j.defaultPrevented).toBe(true);

        field.focus();
        field.setSelectionRange(3, 3);
        field.dispatchEvent(
          new KeyboardEvent("keydown", { key: "h", code: "KeyH", ctrlKey: true, bubbles: true, cancelable: true }),
        );
        expect([field.selectionStart, field.selectionEnd]).toEqual([2, 2]);
        field.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "H",
            code: "KeyH",
            metaKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([0, 2, "backward"]);
      } finally {
        list.remove();
        field.remove();
        useKeymap.setState({ overrides: {} });
      }
    });

    it("changes the case of a text field's selection, or of the word at its caret (#11315)", async () => {
      const run = vi.fn();
      const upper = (text: string) => (text === text.toUpperCase() ? text.toLowerCase() : text.toUpperCase());
      registerAction({
        id: "t.toggleCase",
        title: "Toggle Case",
        when: "editorTextFocus",
        run,
        fieldEdit: { edit: upper, word: /\w/ },
      });
      useKeymap.setState({ overrides: { "t.toggleCase": ["Meta+Shift+U"] } });
      uninstall = installKeyboardDispatcher(window);
      const field = document.createElement("input");
      const changes: string[] = [];
      field.addEventListener("input", () => changes.push(field.value));
      field.value = "find exampleUserName here";
      const readOnly = document.createElement("input");
      readOnly.value = "kept";
      readOnly.readOnly = true;
      document.body.append(field, readOnly);
      const press = (target: HTMLElement) => {
        const e = new KeyboardEvent("keydown", {
          key: "U",
          code: "KeyU",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        });
        target.dispatchEvent(e);
        return e.defaultPrevented;
      };
      try {
        field.focus();
        field.setSelectionRange(5, 20);
        expect(press(field)).toBe(true);
        expect(field.value).toBe("find EXAMPLEUSERNAME here");
        expect([field.selectionStart, field.selectionEnd]).toEqual([5, 20]);
        expect(changes).toEqual(["find EXAMPLEUSERNAME here"]);

        // A caret: the word around it, which stays selected.
        field.setSelectionRange(23, 23);
        expect(press(field)).toBe(true);
        expect(field.value).toBe("find EXAMPLEUSERNAME HERE");
        expect([field.selectionStart, field.selectionEnd]).toEqual([21, 25]);

        // Between two spaces there is no word; a read-only field keeps its text.
        field.value = "a  b";
        field.setSelectionRange(2, 2);
        expect(press(field)).toBe(false);
        readOnly.focus();
        readOnly.setSelectionRange(0, 4);
        expect(press(readOnly)).toBe(false);
        expect(readOnly.value).toBe("kept");
        expect(run).not.toHaveBeenCalled();
      } finally {
        field.remove();
        readOnly.remove();
        useKeymap.setState({ overrides: {} });
      }
    });

    it("runs only the actions a component limits a keystroke to (#7889)", async () => {
      const terminalNew = vi.fn();
      const reopen = vi.fn();
      registerAction({ id: "t.terminalNewTab", title: "new tab", keyWhen: "terminalFocus", run: terminalNew });
      registerAction({ id: "t.reopenClosedTab", title: "reopen", run: reopen });
      PRESETS["__test-keymap-7889"] = { "t.terminalNewTab": ["Ctrl+Shift+T"] };
      useKeymap.setState({ preset: "__test-keymap-7889", overrides: { "t.reopenClosedTab": ["Ctrl+Shift+T"] } });
      setContext("terminalFocus", true);
      uninstall = installKeyboardDispatcher(window);
      const press = (limited: boolean) => {
        const e = new KeyboardEvent("keydown", { code: "KeyT", key: "T", ctrlKey: true, shiftKey: true });
        if (limited) limitKeyActions(e, (id) => id === "t.terminalNewTab");
        window.dispatchEvent(e);
      };
      try {
        press(true);
        await Promise.resolve();
        expect(terminalNew).toHaveBeenCalledOnce();
        expect(reopen).not.toHaveBeenCalled();
        // Without a limit the user's binding wins, as everywhere else.
        press(false);
        await Promise.resolve();
        expect(reopen).toHaveBeenCalledOnce();
      } finally {
        clearContext("terminalFocus");
        delete PRESETS["__test-keymap-7889"];
        useKeymap.setState({ preset: useKeymap.getInitialState().preset, overrides: {} });
      }
    });

    it("keeps a context-free user binding ahead of a preset guarded only by !popupOpen", async () => {
      const guarded = vi.fn();
      const user = vi.fn();
      registerAction({ id: "t.presetBroadGuard", title: "broad", keyWhen: "!popupOpen", run: guarded });
      registerAction({ id: "t.userOverBroad", title: "user", run: user });
      PRESETS["__test-keymap-broad"] = { "t.presetBroadGuard": ["Ctrl+Shift+T"] };
      useKeymap.setState({ preset: "__test-keymap-broad", overrides: { "t.userOverBroad": ["Ctrl+Shift+T"] } });
      uninstall = installKeyboardDispatcher(window);
      try {
        window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyT", key: "T", ctrlKey: true, shiftKey: true }));
        await Promise.resolve();
        expect(user).toHaveBeenCalledOnce();
        expect(guarded).not.toHaveBeenCalled();
      } finally {
        delete PRESETS["__test-keymap-broad"];
        useKeymap.setState({ preset: useKeymap.getInitialState().preset, overrides: {} });
      }
    });

    it.each([
      ["input", "Backspace", { metaKey: true }],
      ["textarea", "Backspace", { metaKey: true }],
      ["input", "Backspace", { ctrlKey: true }],
      ["input", "Delete", { ctrlKey: true }],
      ["input", "Backspace", { altKey: true }],
    ] as const)("leaves %s %s deletion with %j to the text field", async (tag, key, modifiers) => {
      const run = vi.fn();
      const dispose = registerAction({ id: "t.deleteBehindInput", title: "Delete Line", run });
      const modifier = "metaKey" in modifiers ? "Meta" : "ctrlKey" in modifiers ? "Ctrl" : "Alt";
      useKeymap.setState({ overrides: { "t.deleteBehindInput": [`${modifier}+${key}`] } });
      uninstall = installKeyboardDispatcher(window);
      const input = document.createElement(tag);
      document.body.append(input);
      input.focus();
      try {
        const event = new KeyboardEvent("keydown", {
          code: key,
          key,
          ...modifiers,
          bubbles: true,
          cancelable: true,
        });
        input.dispatchEvent(event);
        await Promise.resolve();
        expect(event.defaultPrevented).toBe(false);
        expect(run).not.toHaveBeenCalled();
      } finally {
        input.remove();
        dispose();
      }
    });

    it.each([
      ["Shift-modified input navigation", true, false],
      ["terminal textarea bindings", false, true],
    ] as const)("preserves %s", async (_name, shiftKey, terminal) => {
      const run = vi.fn();
      const dispose = registerAction({ id: "t.inputNavigation", title: "Navigate", run });
      useKeymap.setState({
        overrides: { "t.inputNavigation": [shiftKey ? "Meta+Shift+Backspace" : "Meta+Backspace"] },
      });
      uninstall = installKeyboardDispatcher(window);
      const wrapper = document.createElement("div");
      if (terminal) wrapper.className = "xterm";
      const input = document.createElement(terminal ? "textarea" : "input");
      wrapper.append(input);
      document.body.append(wrapper);
      input.focus();
      try {
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Backspace",
            code: "Backspace",
            metaKey: true,
            shiftKey,
            bubbles: true,
            cancelable: true,
          }),
        );
        await Promise.resolve();
        expect(run).toHaveBeenCalledOnce();
      } finally {
        wrapper.remove();
        dispose();
      }
    });

    it("leaves Ctrl+Enter in a dialog or text field to that control, and still splits a line in the editor", async () => {
      const split = vi.fn();
      const save = vi.fn();
      const hidden = vi.fn();
      const dispose = registerAction({
        id: "t.splitBehindDialog",
        title: "Split Line",
        when: `${TEXT_WHEN} || diffEditorFocus`,
        run: split,
      });
      const disposeSave = registerAction({ id: "t.saveFromField", title: "Save", run: save });
      const disposeHidden = registerAction({
        id: "t.hiddenInPopup",
        title: "Hidden",
        keyWhen: "!popupOpen",
        run: hidden,
      });
      useKeymap.setState({
        overrides: {
          "t.splitBehindDialog": ["Ctrl+Enter"],
          "t.saveFromField": ["Ctrl+S"],
          "t.hiddenInPopup": ["Ctrl+S"],
        },
      });
      setContext("textEditorActive", true);
      setContext("popupOpen", true);
      setContext("editorTextFocus", true);
      setContext("diffEditorFocus", true);
      uninstall = installKeyboardDispatcher(window);
      const message = document.body.appendChild(document.createElement("textarea"));
      const list = document.body.appendChild(document.createElement("div"));
      list.tabIndex = 0;
      const seen = vi.fn();
      message.addEventListener("keydown", seen);
      try {
        const press = (target: HTMLElement, init: KeyboardEventInit) => {
          const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
          target.dispatchEvent(event);
          return event;
        };
        message.focus();
        const commit = press(message, { key: "Enter", code: "Enter", ctrlKey: true });
        list.focus();
        const push = press(list, { key: "Enter", code: "Enter", ctrlKey: true });
        const saved = press(message, { key: "s", code: "KeyS", ctrlKey: true });
        await Promise.resolve();
        expect(split).not.toHaveBeenCalled();
        expect(hidden).not.toHaveBeenCalled();
        expect(commit.defaultPrevented).toBe(false);
        expect(push.defaultPrevented).toBe(false);
        expect(seen).toHaveBeenCalledOnce();
        expect(saved.defaultPrevented).toBe(true);
        expect(save).toHaveBeenCalledOnce();

        // A CodeMirror TextField inside a dialog (e.g. CommitMessageField) must not trigger
        // background editor actions on Ctrl+Enter (#9509).
        const dialog = document.body.appendChild(document.createElement("div"));
        dialog.setAttribute("role", "dialog");
        const dialogField = dialog.appendChild(document.createElement("div"));
        dialogField.className = "cm-editor";
        dialogField.setAttribute("data-editor-text-field", "");
        const dialogContent = dialogField.appendChild(document.createElement("div"));
        dialogContent.tabIndex = 0;
        dialogContent.focus();
        const dialogCommit = press(dialogContent, { key: "Enter", code: "Enter", ctrlKey: true });
        await Promise.resolve();
        expect(split).not.toHaveBeenCalled();
        expect(dialogCommit.defaultPrevented).toBe(false);

        // Neither must one inside a diff, where a review comment is written.
        setContext("popupOpen", false);
        setContext("diffEditorFocus", true);
        const comment = press(dialogContent, { key: "Enter", code: "Enter", ctrlKey: true });
        await Promise.resolve();
        expect(split).not.toHaveBeenCalled();
        expect(comment.defaultPrevented).toBe(false);
        setContext("popupOpen", true);

        // An embedded CodePreview inside a dialog publishes `embeddedEditorFocus` and must keep
        // its editor shortcuts (e.g. Duplicate Line in Find in Files).
        dialogField.removeAttribute("data-editor-text-field");
        setContext("editorTextFocus", false);
        setContext("diffEditorFocus", false);
        const duplicate = vi.fn();
        const disposeDup = registerAction({
          id: "t.duplicateInPreview",
          title: "Duplicate in preview",
          when: "embeddedEditorFocus || diffEditorFocus",
          run: duplicate,
        });
        useKeymap.setState({
          overrides: { ...useKeymap.getState().overrides, "t.duplicateInPreview": ["Ctrl+D"] },
        });
        setContext("embeddedEditorFocus", true);
        try {
          const dupEvent = press(dialogContent, { key: "d", code: "KeyD", ctrlKey: true });
          await Promise.resolve();
          expect(dupEvent.defaultPrevented).toBe(true);
          expect(duplicate).toHaveBeenCalledOnce();

          setContext("embeddedEditorFocus", false);
          setContext("diffEditorFocus", true);
          press(dialogContent, { key: "d", code: "KeyD", ctrlKey: true });
          await Promise.resolve();
          expect(duplicate).toHaveBeenCalledTimes(2);
        } finally {
          setContext("embeddedEditorFocus", false);
          disposeDup();
          dialog.remove();
        }

        const editor = document.body.appendChild(document.createElement("div"));
        editor.className = "cm-editor";
        const content = editor.appendChild(document.createElement("div"));
        content.tabIndex = 0;
        content.focus();
        press(content, { key: "Enter", code: "Enter", ctrlKey: true });
        await Promise.resolve();
        expect(split).toHaveBeenCalledOnce();
        editor.remove();
      } finally {
        message.remove();
        list.remove();
        dispose();
        disposeSave();
        disposeHidden();
        clearContext("textEditorActive");
        clearContext("popupOpen");
        clearContext("editorTextFocus");
        clearContext("diffEditorFocus");
      }
    });

    it("waits 2s for a chord's second stroke and swallows a wrong one", async () => {
      vi.useFakeTimers();
      try {
        const chord = vi.fn();
        registerAction({ id: "t.chord2", title: "chord2", run: chord });
        useKeymap.setState({ overrides: { "t.chord2": ["Meta+K Meta+C"] } });
        uninstall = installKeyboardDispatcher(window);
        const press = (code: string, init: KeyboardEventInit) => {
          const e = new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true, ...init });
          window.dispatchEvent(e);
          return e;
        };
        press("KeyK", { key: "k", metaKey: true });
        vi.advanceTimersByTime(1900);
        press("KeyC", { key: "c", metaKey: true });
        await Promise.resolve();
        expect(chord).toHaveBeenCalledOnce();

        press("KeyK", { key: "k", metaKey: true });
        expect(press("KeyX", { key: "x" }).defaultPrevented).toBe(true);
        // The chord is over: the next stroke is an ordinary key again.
        expect(press("KeyC", { key: "c", metaKey: true }).defaultPrevented).toBe(false);

        press("KeyK", { key: "k", metaKey: true });
        vi.advanceTimersByTime(2001);
        press("KeyC", { key: "c", metaKey: true });
        await Promise.resolve();
        expect(chord).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("menu shortcuts", () => {
    const initial = useKeymap.getState();
    const release: (() => void)[] = [];
    afterEach(() => {
      release.splice(0).forEach((dispose) => dispose());
      useKeymap.setState(initial);
    });

    const ctrl = (key: string, init?: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", {
        key,
        code: key.length === 1 ? "Key" + key.toUpperCase() : key,
        ctrlKey: true,
        cancelable: true,
        bubbles: true,
        ...init,
      });
      window.dispatchEvent(event);
      return event;
    };

    function setup(menuBinding: string, globalBindings: string[], when?: string) {
      const global = vi.fn();
      const run = vi.fn();
      const dismiss = vi.fn();
      const scope = { focused: true };
      useKeymap.setState({ overrides: { "t.menu": [menuBinding], "t.global": globalBindings } });
      release.push(
        registerAction({ id: "t.global", title: "Global", when, run: global }),
        registerMenuShortcuts({
          ownsEvent: () => scope.focused,
          reservesKey: (e) => e.key === "Escape",
          match: (exact, prefixes) => {
            if (exact.includes("t.menu")) return run;
            if (prefixes.includes("t.menu")) return "prefix";
          },
          dismiss,
        }),
        installKeyboardDispatcher(),
      );
      return { global, run, dismiss, scope };
    }

    it("completes a menu chord ahead of competing globals and dismisses for a completed global chord", () => {
      const { global, run, dismiss } = setup("Ctrl+K C", ["Ctrl+K", "Ctrl+K Ctrl+C", "Ctrl+X", "Ctrl+Y Ctrl+X"]);
      ctrl("k");
      ctrl("c");
      expect(run).toHaveBeenCalledOnce();
      ctrl("k");
      expect(ctrl("x").defaultPrevented).toBe(true);
      expect(global).not.toHaveBeenCalled();
      ctrl("y");
      expect(dismiss).not.toHaveBeenCalled();
      ctrl("x");
      expect(global).toHaveBeenCalledOnce();
      expect(dismiss).toHaveBeenCalledOnce();
    });

    it("keeps the menu when the action registry declines a global match", () => {
      // Keyboard dispatch supplies this context for popups, while action execution rechecks its own context.
      setContext("popupOpen", true);
      try {
        const { global, dismiss } = setup("Ctrl+F8", ["Ctrl+F9"], "suspendEditorKeys");
        expect(ctrl("F9").defaultPrevented).toBe(true);
        expect(global).not.toHaveBeenCalled();
        expect(dismiss).not.toHaveBeenCalled();
      } finally {
        clearContext("popupOpen");
      }
    });

    it("dismisses after a global double Shift shortcut", () => {
      const { global, dismiss } = setup("Ctrl+F8", ["Shift Shift"]);
      const tap = () => {
        ctrl("Shift", { ctrlKey: false, shiftKey: true });
        window.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift" }));
      };
      tap();
      expect(dismiss).not.toHaveBeenCalled();
      tap();
      expect(global).toHaveBeenCalledOnce();
      expect(dismiss).toHaveBeenCalledOnce();
    });

    it("cancels a menu chord on Escape, scope loss and timeout", () => {
      vi.useFakeTimers();
      try {
        const { global, run, scope } = setup("Ctrl+K Ctrl+C", ["Ctrl+C"]);
        ctrl("k");
        expect(ctrl("Escape", { ctrlKey: false }).defaultPrevented).toBe(false);
        ctrl("c");
        ctrl("k");
        scope.focused = false;
        window.dispatchEvent(new FocusEvent("focusin"));
        scope.focused = true;
        ctrl("c");
        ctrl("k");
        vi.advanceTimersByTime(2001);
        ctrl("c");
        expect(global).toHaveBeenCalledTimes(3);
        expect(run).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("suppresses repeats after the menu closes and honors action limits and restricted keys", () => {
      const { global, run, scope } = setup("Ctrl+F4", ["Ctrl+F4"]);
      const limited = new KeyboardEvent("keydown", { key: "F4", code: "F4", ctrlKey: true });
      limitKeyActions(limited, (id) => id === "t.global");
      window.dispatchEvent(limited);
      dispatchForwardedKey(window, { key: "F4", code: "F4", ctrlKey: true });
      expect(run).not.toHaveBeenCalled();
      expect(global).toHaveBeenCalledOnce();

      ctrl("F4");
      scope.focused = false;
      expect(ctrl("F4", { repeat: true }).defaultPrevented).toBe(true);
      expect(run).toHaveBeenCalledOnce();
      expect(global).toHaveBeenCalledOnce();
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "F4", code: "F4", ctrlKey: true }));
      ctrl("F4");
      expect(global).toHaveBeenCalledTimes(2);
    });
  });

  describe("double Shift", () => {
    let uninstall = () => {};
    afterEach(() => uninstall());

    function setup() {
      const run = vi.fn();
      registerAction({ id: "t.doubleShift", title: "double shift", run });
      useKeymap.setState({ overrides: { "t.doubleShift": ["Shift Shift"] } });
      let t = 1000;
      uninstall = installKeyboardDispatcher(window, () => t);
      const at = (ms: number) => (t = ms);
      const shift = (type: "keydown" | "keyup", ms: number) => {
        at(ms);
        window.dispatchEvent(
          new KeyboardEvent(type, { key: "Shift", code: "ShiftLeft", shiftKey: type === "keydown" }),
        );
      };
      const tap = (ms: number, hold = 50) => {
        shift("keydown", ms);
        shift("keyup", ms + hold);
      };
      return { run, at, shift, tap };
    }

    it("fires on the second release when every step is within 300ms", async () => {
      const { run, tap } = setup();
      tap(1000);
      tap(1200);
      await Promise.resolve();
      expect(run).toHaveBeenCalledOnce();
    });

    it("ignores the Shift of the phone's on-screen keyboard, not of a hardware one", async () => {
      const { run, tap } = setup();
      document.documentElement.toggleAttribute("data-keyboard", true);
      tap(1000);
      tap(1200);
      await Promise.resolve();
      document.documentElement.toggleAttribute("data-keyboard", false);
      expect(run).not.toHaveBeenCalled();
      tap(2000);
      tap(2200);
      await Promise.resolve();
      expect(run).toHaveBeenCalledOnce();
    });

    it("ignores slow steps", () => {
      const { run, tap, shift } = setup();
      tap(1000);
      tap(1400);
      expect(run).not.toHaveBeenCalled();
      shift("keydown", 2000);
      shift("keyup", 2400); // held too long
      tap(2500);
      expect(run).not.toHaveBeenCalled();
    });

    it("ignores a double Shift whose key presses a plugin frame without ide.commands passes on", async () => {
      const { run, at, shift } = setup();
      const frame = document.body.appendChild(document.createElement("iframe"));
      const press = (ms: number) => {
        at(ms);
        dispatchForwardedKey(frame, { key: "Shift", code: "ShiftLeft", shiftKey: true });
      };
      press(1000);
      shift("keyup", 1050);
      press(1200);
      shift("keyup", 1250);
      await Promise.resolve();
      expect(run).not.toHaveBeenCalled();
      frame.remove();
    });

    it("ignores Shift tapped right after typing", () => {
      const { run, tap, at } = setup();
      at(990);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA" }));
      tap(1000);
      tap(1150);
      expect(run).not.toHaveBeenCalled();
    });

    it("is cancelled by a click or another key while Shift is held", () => {
      const { run, tap, shift } = setup();
      shift("keydown", 1000);
      window.dispatchEvent(new MouseEvent("mousedown", { shiftKey: true }));
      shift("keyup", 1100);
      tap(1200);
      expect(run).not.toHaveBeenCalled();

      shift("keydown", 3000);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", shiftKey: true }));
      shift("keyup", 3100);
      tap(3400);
      expect(run).not.toHaveBeenCalled();
    });
  });

  describe("double modifier with a key", () => {
    let uninstall = () => {};
    afterEach(() => uninstall());

    it("parses, validates and formats the gesture", () => {
      expect(parseDoubleModifier("alt alt+up")).toEqual({ modifier: "Alt", key: "up" });
      expect(parseDoubleModifier("Ctrl Ctrl")).toEqual({ modifier: "Ctrl", key: null });
      expect(parseDoubleModifier("Alt Ctrl+Up")).toBeNull();
      expect(isValidBinding("Alt Alt+Up")).toBe(true);
      expect(normalizeBinding("alt ALT+Down")).toBe("Alt Alt+Down");
      expect(formatBinding("Alt Alt+Up", true)).toBe("⌥⌥↑");
      expect(formatBinding("Ctrl Ctrl+Up", false)).toBe("Ctrl, Ctrl+Up");
    });

    function setup() {
      const above = vi.fn();
      const anything = vi.fn();
      registerAction({ id: "t.cloneAbove", title: "clone above", run: above });
      registerAction({ id: "t.ctrlCtrl", title: "ctrl ctrl", run: anything });
      useKeymap.setState({ overrides: { "t.cloneAbove": ["Alt Alt+Up"], "t.ctrlCtrl": ["Ctrl Ctrl"] } });
      let t = 1000;
      uninstall = installKeyboardDispatcher(window, () => t);
      const mod = (type: "keydown" | "keyup", key: "Alt" | "Control", ms: number) => {
        t = ms;
        const held = type === "keydown";
        window.dispatchEvent(
          new KeyboardEvent(type, {
            key,
            code: `${key}Left`,
            altKey: key === "Alt" && held,
            ctrlKey: key === "Control" && held,
          }),
        );
      };
      const up = (ms: number) => {
        t = ms;
        const e = new KeyboardEvent("keydown", { key: "ArrowUp", code: "ArrowUp", altKey: true, cancelable: true });
        window.dispatchEvent(e);
        return e;
      };
      return { above, anything, mod, up };
    }

    it("runs while the second press is held, once per key press", async () => {
      const { above, mod, up } = setup();
      mod("keydown", "Alt", 1000);
      mod("keyup", "Alt", 1100);
      mod("keydown", "Alt", 1200);
      expect(up(1500).defaultPrevented).toBe(true);
      up(1700);
      mod("keyup", "Alt", 1800);
      await Promise.resolve();
      expect(above).toHaveBeenCalledTimes(2);
      // A single press is plain Alt+Up again.
      mod("keydown", "Alt", 3000);
      expect(up(3100).defaultPrevented).toBe(false);
    });

    it("leaves a single press to a plain binding of the same key", async () => {
      const { above, mod, up } = setup();
      const scroll = vi.fn();
      registerAction({ id: "t.scrollUp", title: "scroll up", run: scroll });
      useKeymap.setState({ overrides: { ...useKeymap.getState().overrides, "t.scrollUp": ["Alt+Up"] } });
      mod("keydown", "Alt", 1000);
      mod("keyup", "Alt", 1100);
      mod("keydown", "Alt", 1200);
      up(1500);
      mod("keyup", "Alt", 1800);
      mod("keydown", "Alt", 3000);
      expect(up(3100).defaultPrevented).toBe(true);
      await Promise.resolve();
      expect(above).toHaveBeenCalledOnce();
      expect(scroll).toHaveBeenCalledOnce();
    });

    it("fires a bare double tap of another modifier on its second release", async () => {
      const { anything, mod } = setup();
      mod("keydown", "Control", 1000);
      mod("keyup", "Control", 1050);
      mod("keydown", "Control", 1150);
      mod("keyup", "Control", 1200);
      await Promise.resolve();
      expect(anything).toHaveBeenCalledOnce();
    });
  });

  describe("AltGr", () => {
    let uninstall = () => {};
    afterEach(() => {
      uninstall();
      usePlatform.setState({ os: "macos" });
      document.body.innerHTML = "";
    });

    const altGr = (key: string, code: string, target: EventTarget) => {
      const e = new KeyboardEvent("keydown", {
        key,
        code,
        ctrlKey: true,
        altKey: true,
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      Object.defineProperty(e, "getModifierState", { value: (k: string) => k === "AltGraph" });
      target.dispatchEvent(e);
      return e;
    };

    it("lets AltGr characters reach text fields on Windows / Linux", async () => {
      usePlatform.setState({ os: "windows" });
      const run = vi.fn();
      registerAction({ id: "t.altGr", title: "altGr", run });
      useKeymap.setState({ overrides: { "t.altGr": ["Ctrl+Alt+0"] } });
      uninstall = installKeyboardDispatcher(window);
      const input = document.body.appendChild(document.createElement("textarea"));
      expect(altGr("}", "Digit0", input).defaultPrevented).toBe(false);
      const root = document.body.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
      expect(altGr("}", "Digit0", root.appendChild(document.createElement("textarea"))).defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(run).not.toHaveBeenCalled();
      // No AltGr character on that key (or not typing): it is the shortcut.
      altGr("0", "Digit0", input);
      altGr("}", "Digit0", document.body);
      await Promise.resolve();
      expect(run).toHaveBeenCalledTimes(2);
    });

    describe("Ctrl+Alt on Windows, reported as AltGraph", () => {
      const press = (target: EventTarget, type: string, key: string, code: string, altGraph = false) => {
        const e = new KeyboardEvent(type, {
          key,
          code,
          modifierAltGraph: altGraph,
          bubbles: true,
          composed: true,
          cancelable: true,
        });
        target.dispatchEvent(e);
        return e;
      };
      const setup = () => {
        usePlatform.setState({ os: "windows" });
        const run = vi.fn();
        registerAction({ id: "t.altGr", title: "altGr", run });
        useKeymap.setState({ overrides: { "t.altGr": ["Ctrl+Alt+L"] } });
        uninstall = installKeyboardDispatcher(window);
        return { run, input: document.body.appendChild(document.createElement("textarea")) };
      };
      afterEach(() => window.dispatchEvent(new Event("blur")));

      it("runs the shortcut in a text field for the left Alt key", async () => {
        const { run, input } = setup();
        press(input, "keydown", "Control", "ControlLeft");
        press(input, "keydown", "Alt", "AltLeft");
        const e = press(input, "keydown", "ł", "KeyL", true);
        await Promise.resolve();
        expect(run).toHaveBeenCalledOnce();
        expect(e.defaultPrevented).toBe(true);
        expect(strokeOf(e)).toBe("Ctrl+Alt+L");
        expect(isModifiedCharacter(e)).toBe(false);
        // A key without a shortcut types its character.
        expect(press(input, "keydown", "ą", "KeyA", true).defaultPrevented).toBe(false);
      });

      it("types the character for the AltGr key", async () => {
        const { run, input } = setup();
        // Windows presses Control along with AltGr.
        press(input, "keydown", "Control", "ControlLeft");
        press(input, "keydown", "AltGraph", "AltRight", true);
        const e = press(input, "keydown", "ł", "KeyL", true);
        await Promise.resolve();
        expect(run).not.toHaveBeenCalled();
        expect(e.defaultPrevented).toBe(false);
        expect(isModifiedCharacter(e)).toBe(true);
      });

      it("forgets modifiers released, also while the window has no focus", async () => {
        const { run, input } = setup();
        press(input, "keydown", "Control", "ControlLeft");
        press(input, "keydown", "Alt", "AltLeft");
        press(input, "keyup", "Alt", "AltLeft");
        expect(press(input, "keydown", "ł", "KeyL", true).defaultPrevented).toBe(false);
        press(input, "keydown", "Alt", "AltLeft");
        window.dispatchEvent(new Event("blur"));
        expect(press(input, "keydown", "ł", "KeyL", true).defaultPrevented).toBe(false);
        await Promise.resolve();
        expect(run).not.toHaveBeenCalled();
      });
    });

    it("never applies on macOS, where ⌥ shortcuts type symbols", () => {
      usePlatform.setState({ os: "macos" });
      const input = document.createElement("input");
      const e = {
        key: "ƒ",
        code: "KeyF",
        target: input,
        metaKey: false,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        getModifierState: () => true,
      };
      expect(isAltGrTyping(e)).toBe(false);
    });
  });
});

describe("isFindStroke", () => {
  afterEach(() => useKeymap.setState({ preset: defaultPreset(), overrides: {} }));

  it("uses Find, or the Find/Replace binding when the keymap leaves Find unbound", () => {
    useKeymap.setState({ preset: "intellij-windows", overrides: {} });
    expect(isFindStroke("Ctrl+F")).toBe(true);
    expect(isFindStroke("Ctrl+R")).toBe(false);
    useKeymap.setState({ preset: "eclipse-windows", overrides: {} });
    expect(isFindStroke("Ctrl+F")).toBe(true);
    expect(isFindStroke("Ctrl+R")).toBe(false);
  });
});
