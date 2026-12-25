import { afterEach, describe, expect, it, vi } from "vitest";
import { allActions, registerAction } from "@/platform/actions";
import {
  applyKeymapSettings,
  bindingsFor,
  defaultPreset,
  installKeyboardDispatcher,
  isValidBinding,
  normalizeBinding,
  PRESETS,
  registerExtensionBindings,
  strokeOf,
  suspendKeyboardDispatch,
  useKeymap,
} from "@/platform/keymap";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { vscodeMacos } from "@/platform/keymaps/vscode-macos";
import {
  actionHasAbbreviation,
  addAbbreviation,
  addBinding,
  bindingMatches,
  parseShortcutQuery,
  shortcutQueryMatches,
  findConflicts,
  isModified,
  removeAbbreviation,
  removeBinding,
  removeConflicts,
  resetBindings,
  resolveBindings,
  switchPreset,
  whensOverlap,
  activeDraft,
  copyName,
  deleteKeymap,
  duplicateKeymap,
  keymapName,
  renameKeymap,
  validateKeymapName,
  withCustomOverrides,
  withBindings,
  type KeymapDraft,
} from "../keymap/model";
import { buildKeymapTree, keymapJson, keymapSearchLabels } from "../keymap/KeymapPage";
import { groupPath } from "../keymap/groups";
import { registerEditorActions } from "@/editor/core/actions";
import { registerLspActions } from "@/editor/lsp/actions";
import { matchActions } from "@/features/search/everywhere/model";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";

it("finds the translated declaration action by 声明 and its English title", async () => {
  const dispose = registerLspActions();
  try {
    await setLocale("zh");
    for (const query of ["声明", "Go to Declaration or Usages"]) {
      const tree = buildKeymapTree(allActions(), { preset: "intellij-macos", overrides: {} }, query, "");
      const titles = (nodes: typeof tree): string[] =>
        nodes.flatMap((node) => (node.kind === "group" ? titles(node.children) : [node.action.title]));
      expect(titles(tree)).toContain("转到声明或用法");
    }
  } finally {
    dispose();
    _resetI18nForTests();
  }
});

describe("keymapJson", () => {
  it("exports the keymap's name, base preset and every bound action", () => {
    registerEditorActions();
    const out = JSON.parse(
      keymapJson("My Keymap", "intellij-macos", allActions(), { preset: "intellij-macos", overrides: {} }),
    );
    expect(out.name).toBe("My Keymap");
    expect(out.basedOn).toBe("intellij-macos");
    expect(out.actions["code.duplicateLine"]).toEqual(["Meta+D"]);
    expect(out.actions["navigate.gotoLine"]).toEqual(["Meta+L"]);
    // Unbound actions are omitted, not exported as empty lists.
    expect(Object.values(out.actions).every((keys) => Array.isArray(keys) && keys.length > 0)).toBe(true);
  });

  it("exports overrides over the preset", () => {
    registerEditorActions();
    const out = JSON.parse(
      keymapJson("Custom", "intellij-macos", allActions(), {
        preset: "intellij-macos",
        overrides: { "code.duplicateLine": ["Ctrl+T"] },
      }),
    );
    expect(out.actions["code.duplicateLine"]).toEqual(["Ctrl+T"]);
  });
});

const key = (
  code: string,
  mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {},
  k = "",
) => ({
  code,
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe("shortcut recording + normalization", () => {
  it("records strokes in canonical form", () => {
    expect(strokeOf(key("KeyD", { metaKey: true, shiftKey: true }, "d"))).toBe("Shift+Meta+D");
    expect(normalizeBinding("Meta+Shift+D")).toBe("Shift+Meta+D");
    expect(strokeOf(key("Comma", { metaKey: true }, ","))).toBe("Meta+,");
    expect(strokeOf(key("F12", { altKey: true }))).toBe("Alt+F12");
    expect(strokeOf(key("MetaLeft", { metaKey: true }, "Meta"))).toBeNull();
    expect(normalizeBinding("meta+k   META+c")).toBe("Meta+K Meta+C");
  });

  it("validates bindings from settings files", () => {
    expect(isValidBinding("Meta+Shift+O")).toBe(true);
    expect(isValidBinding("Meta+K Meta+C")).toBe(true);
    expect(isValidBinding("Shift Shift")).toBe(true);
    expect(isValidBinding("F8")).toBe(true);
    expect(isValidBinding("Hyper+K")).toBe(false);
    expect(isValidBinding("A B C")).toBe(false);
    expect(isValidBinding("")).toBe(false);
    expect(isValidBinding(42)).toBe(false);
  });
});

describe("action shortcut inheritance", () => {
  const parent = "view.jumpToSource";
  const child = "diff.jumpToSource";
  const draft = { preset: "intellij-windows", overrides: { [parent]: ["Ctrl+F8", "Alt+Button2"] } };

  it("keeps the Services tree fallback out of Keymap and Eclipse F4 conflicts", () => {
    const docker = "docker.jumpToSource";
    const actions = [
      { id: docker, title: "Docker", when: "projectOpen", sharedKeyWhen: "servicesViewFocus" },
      { id: "navigate.typeHierarchy", title: "Type Hierarchy" },
      { id: "db.editData", title: "Edit Data" },
    ];
    for (const preset of ["eclipse-macos", "eclipse-windows"]) {
      const defaults = { preset, overrides: {} };
      expect(resolveBindings(defaults, docker)).toEqual([]);
      expect(findConflicts(defaults, "F4", "navigate.typeHierarchy", actions).map((c) => c.actionId)).toEqual([
        "db.editData",
      ]);
    }
    const detached = withBindings(draft, docker, resolveBindings(draft, docker));
    expect(detached[docker]).toEqual(draft.overrides[parent]);
  });

  it("follows edits in a draft and a saved custom keymap, keeping older child overrides", () => {
    const overrides = { ...draft.overrides, "project.open": [], "debug.jumpToSource": ["F4"] };
    const original = useKeymap.getState();
    try {
      applyKeymapSettings("custom.mine", {}, { "custom.mine": { parent: draft.preset, overrides } });
      for (const id of [child, "debug.memory.jumpToSource", "docker.jumpToSource", "find.popup.openResult"]) {
        expect(resolveBindings({ ...draft, overrides }, id)).toEqual(draft.overrides[parent]);
        expect(bindingsFor(id)).toEqual(draft.overrides[parent]);
      }
      expect(bindingsFor("project.open")).toEqual([]);
      expect(bindingsFor("debug.jumpToSource")).toEqual(["F4"]);
    } finally {
      useKeymap.setState(original);
    }
  });

  it("checks active child scopes and removes a shared conflict once without detaching children", () => {
    const actions = [
      { id: parent, title: "Jump to Source" },
      { id: child, title: "Diff", when: "diffEditorFocus" },
      { id: "project.open", title: "Project", when: "projectViewFocus" },
      { id: "other", title: "Other", when: "projectOpen", keyWhen: "projectViewFocus" },
      { id: "global", title: "Global" },
    ];
    const d = { ...draft, overrides: { ...draft.overrides, other: ["Ctrl+F8 F9"] } };
    // A chord on a child must never offer to strip its prefix from the whole family.
    expect(
      findConflicts(draft, "Ctrl+F8 F9", child, [...actions, { id: "find.popup.openResult", title: "Open Result" }]),
    ).toEqual([]);
    expect(findConflicts(d, "Ctrl+F8", parent, actions).map((c) => c.actionId)).toEqual(["other"]);
    const detached = { ...d, overrides: { ...d.overrides, "project.open": [] } };
    expect(findConflicts(detached, "Ctrl+F8", parent, actions)).toEqual([]);
    const conflicts = findConflicts(draft, "Ctrl+F8", "global", actions);
    expect(conflicts.map((c) => c.actionId)).toEqual([parent]);
    expect(removeConflicts(draft, conflicts)).toEqual({ [parent]: ["Alt+Button2"] });
  });

  it("checks an independent shortcut outside the view but keeps a copy of a shared key local", () => {
    const docker = "docker.jumpToSource";
    const actions = [
      { id: docker, title: "Docker", when: "projectOpen", sharedKeyWhen: "servicesViewFocus" },
      { id: "other", title: "Other", when: "projectViewFocus" },
    ];
    const own = { preset: draft.preset, overrides: { [docker]: ["F4", "F13"] } };
    expect(findConflicts(own, "F4", "other", actions)).toEqual([]);
    expect(findConflicts(own, "F13", "other", actions).map((c) => c.actionId)).toEqual([docker]);
  });

  it("detaches on edit even when empty or equal to a preset, and resets to the current parent", () => {
    const edited = addBinding(draft, child, "F4");
    expect(edited[child]).toEqual(["Ctrl+F8", "Alt+Button2", "F4"]);
    const removed = removeBinding({ ...draft, overrides: edited }, child, "Alt+Button2");
    const own = removeBinding({ ...draft, overrides: removed }, child, "Ctrl+F8");
    expect(own[child]).toEqual(["F4"]);
    const cleared = removeBinding({ ...draft, overrides: own }, child, "F4");
    const next = switchPreset({ ...draft, overrides: cleared }, "vscode-windows");
    expect(next.overrides[child]).toEqual([]);
    expect(resolveBindings({ ...next, overrides: resetBindings(next, child) }, child)).toEqual(draft.overrides[parent]);
    expect(resolveBindings({ ...draft, overrides: { [parent]: [] } }, child)).toEqual([]);
  });
});

describe("overrides", () => {
  const draft: KeymapDraft = { preset: "intellij-macos", overrides: {} };

  it("adds, removes and resets, dropping overrides equal to the preset", () => {
    const added = addBinding(draft, "file.save", "Ctrl+S");
    expect(added["file.save"]).toEqual(["Meta+S", "Ctrl+S"]);
    const d2 = { ...draft, overrides: added };
    expect(isModified(d2, "file.save")).toBe(true);
    expect(removeBinding(d2, "file.save", "Ctrl+S")).toEqual({});
    const unbound = removeBinding(draft, "file.save", "Meta+S");
    expect(unbound).toEqual({ "file.save": [] });
    expect(resolveBindings({ ...draft, overrides: unbound }, "file.save")).toEqual([]);
    expect(resetBindings(d2, "file.save")).toEqual({});
  });

  it("de-duplicates equivalent bindings", () => {
    expect(addBinding(draft, "file.save", "meta+s")).toEqual({});
  });

  it("switching presets keeps real overrides and rebases the rest", () => {
    const d = {
      preset: "intellij-macos",
      overrides: { "file.save": ["Meta+S", "Ctrl+S"], "navigate.gotoFile": ["Meta+P"] },
    };
    const next = switchPreset(d, "vscode-macos");
    expect(next.preset).toBe("vscode-macos");
    // Meta+P is VS Code's own default for gotoFile: no longer an override.
    expect(next.overrides).toEqual({ "file.save": ["Meta+S", "Ctrl+S"] });
    expect(resolveBindings(next, "navigate.gotoFile")).toEqual(["Meta+P"]);
    expect(resolveBindings(next, "navigate.declaration")).toEqual(["F12"]);
  });
});

describe("plugin shortcuts", () => {
  it("show as the defaults, can be removed or changed, and take part in conflicts", () => {
    const preset = defaultPreset();
    const id = "plugin.acme.tidy";
    const unregister = registerExtensionBindings(id, ["Ctrl+Alt+Shift+F9"]);
    try {
      const draft = { preset, overrides: {} };
      expect(resolveBindings(draft, id)).toEqual([normalizeBinding("Ctrl+Alt+Shift+F9")]);
      expect(isModified(draft, id)).toBe(false);
      const removed = removeBinding(draft, id, "Ctrl+Alt+Shift+F9");
      expect(removed[id]).toEqual([]);
      expect(resolveBindings({ preset, overrides: removed }, id)).toEqual([]);
      expect(resetBindings({ preset, overrides: removed }, id)).toEqual({});
      const conflicts = findConflicts(draft, "Ctrl+Alt+Shift+F9", "acme.other", [
        { id: "acme.other", title: "Other" },
        { id, title: "Tidy" },
      ]);
      expect(conflicts.map((c) => c.actionId)).toContain(id);
    } finally {
      unregister();
    }
  });
});

describe("conflicts", () => {
  const actions = [
    { id: "code.duplicateLine", title: "Duplicate Line", category: "Code", when: "editorFocus" },
    { id: "vcs.showDiff", title: "Show Diff", category: "VCS", when: "changesViewFocus" },
    { id: "project.newFile", title: "New File", category: "Project", when: "projectViewFocus" },
    { id: "code.generate", title: "Generate", category: "Code", when: "editorFocus" },
    { id: "chord.one", title: "Chord", when: undefined },
    { id: "mine", title: "Mine", when: "editorFocus" },
  ];
  const draft: KeymapDraft = {
    preset: "intellij-macos",
    overrides: { "chord.one": ["Meta+K Meta+C"], mine: [] },
  };

  it("reports same-binding conflicts in overlapping contexts only", () => {
    const c = findConflicts(draft, "Meta+D", "mine", actions);
    expect(c.map((x) => x.actionId)).toEqual(["code.duplicateLine"]);
    expect(c[0]!.kind).toBe("same");
    // Meta+N: New File (project view) and Generate (editor) — only the editor one overlaps.
    expect(findConflicts(draft, "Meta+N", "mine", actions).map((x) => x.actionId)).toEqual(["code.generate"]);
  });

  it("reports chord prefix conflicts", () => {
    const c = findConflicts(draft, "Meta+K", "mine", actions);
    expect(c).toContainEqual(
      expect.objectContaining({ actionId: "chord.one", kind: "prefix", binding: "Meta+K Meta+C" }),
    );
  });

  it("removes other assignments", () => {
    const c = findConflicts(draft, "Meta+D", "mine", actions);
    const overrides = removeConflicts(draft, c);
    expect(overrides["code.duplicateLine"]).toEqual([]);
    expect(overrides["vcs.showDiff"]).toBeUndefined();
  });

  it("respects keyWhen focus scopes when reporting conflicts", () => {
    const scoped = [
      {
        id: "terminal.new",
        title: "New Terminal Tab",
        category: "Terminal",
        when: "projectOpen",
        keyWhen: "terminalFocus",
      },
      {
        id: "terminal.newInEditor",
        title: "New Terminal Tab in Editor",
        category: "Terminal",
        when: "projectOpen",
        keyWhen: "!terminalFocus && activeToolWindow != 'terminal' && !popupOpen",
      },
      { id: "vcs.update", title: "Update Project…", category: "Git", when: "vcsAvailable" },
    ];
    const c = findConflicts({ preset: "intellij-macos", overrides: {} }, "Meta+T", "terminal.newInEditor", scoped);
    expect(c.map((x) => x.actionId)).toEqual(["vcs.update"]);
  });

  it("evaluates when-clause overlap", () => {
    expect(whensOverlap(undefined, "editorFocus")).toBe(true);
    expect(whensOverlap("editorFocus", "editorFocus")).toBe(true);
    expect(whensOverlap("editorFocus", "!editorFocus")).toBe(false);
    expect(whensOverlap("editorFocus", "projectViewFocus")).toBe(false);
    expect(whensOverlap("editorFocus && lang == 'rust'", "lang == 'go'")).toBe(false);
    expect(whensOverlap("editorFocus || debug", "debug && !editorFocus")).toBe(true);
    expect(whensOverlap("a == 1", "a != 1")).toBe(false);
    // Focus keys: one focus location at a time; views imply toolWindowFocus.
    expect(whensOverlap("editorFocus", "terminalFocus")).toBe(false);
    expect(whensOverlap("editorFocus", "editorTextFocus")).toBe(true);
    expect(whensOverlap("toolWindowFocus && !popupOpen", "projectViewFocus")).toBe(true);
    expect(whensOverlap("toolWindowFocus", "editorFocus")).toBe(false);
    expect(whensOverlap("projectOpen", "editorFocus")).toBe(true);
  });
});

describe("shortcut search", () => {
  it.each(Object.keys(PRESETS))("keeps mouse-only selection actions configurable in %s", (preset) => {
    const dispose = registerEditorActions();
    const originalKeymap = useKeymap.getState();
    try {
      for (const [id, title] of [
        ["editor.addOrRemoveCaret", "Add or Remove Caret"],
        ["editor.createRectangularSelectionOnMouseDrag", "Create Rectangular Selection on Mouse Drag"],
      ] as const) {
        expect(matchActions(allActions(), title, { isEnabled: () => true, recent: [id] })).toEqual([]);
        const variants: KeymapDraft["overrides"][] = [{}, { [id]: ["Alt+Button1"] }, { [id]: [] }];
        for (const overrides of variants) {
          useKeymap.setState({ preset, overrides });
          expect(keymapSearchLabels()).toContain(title);
          const tree = buildKeymapTree(allActions(), { preset, overrides }, title, "");
          const group = tree.find((node) => node.key === "grp:Editor Actions");
          expect(group?.kind === "group" && group.children.map((node) => node.key)).toEqual([id]);
        }
      }
    } finally {
      useKeymap.setState(originalKeymap);
      dispose();
    }
  });

  it("finds the identifier case action by name and by each style it converts between", () => {
    const dispose = registerEditorActions();
    try {
      for (const query of ["Cycle Identifier Case", "camel", "snake", "kebab", "pascal"]) {
        expect(matchActions(allActions(), query, { isEnabled: () => true, recent: [] }).map((a) => a.id)).toContain(
          "code.cycleCase",
        );
      }
    } finally {
      dispose();
    }
  });

  it("matches exact bindings and chord first strokes", () => {
    expect(bindingMatches(["Meta+K Meta+C"], "Meta+K")).toBe(true);
    expect(bindingMatches(["Shift+Meta+O"], "Meta+Shift+O")).toBe(true);
    expect(bindingMatches(["Meta+O"], "Meta+Shift+O")).toBe(false);
  });

  it("reads typed shortcut text in the search field", () => {
    const m = (bindings: string[], query: string) => {
      const parsed = parseShortcutQuery(query);
      return !!parsed && shortcutQueryMatches(bindings, parsed);
    };
    for (const q of [
      "ctrl+shift+n",
      "Ctrl+Shift+N",
      "shift+ctrl+n",
      "ctrl shift n",
      "Ctrl + Shift + N",
      "control+shift+n",
    ])
      expect(m(["Ctrl+Shift+N"], q)).toBe(true);
    expect(m(["Ctrl+N"], "ctrl+shift+n")).toBe(false);
    expect(m(["Ctrl+Shift+N"], "ctrl+n")).toBe(false);
    // Only modifiers typed so far: every shortcut holding them.
    expect(m(["Ctrl+Shift+N"], "ctrl")).toBe(true);
    expect(m(["Ctrl+Shift+N"], "ctrl+shift")).toBe(true);
    expect(m(["Ctrl+Shift+N"], "ctrl+shift+")).toBe(true);
    expect(m(["Alt+N"], "ctrl")).toBe(false);
    expect(m(["Shift+Meta+O"], "⇧⌘O")).toBe(true);
    expect(m(["Shift+Meta+O"], "cmd+shift+o")).toBe(true);
    expect(m(["Meta+K Meta+C"], "Meta+K, Meta+C")).toBe(true);
    expect(m(["Meta+K Meta+C"], "cmd+k")).toBe(true);
    expect(m(["Meta+K Meta+C"], "cmd+k cmd+x")).toBe(false);
    expect(m(["Shift Shift"], "shift")).toBe(true);
    expect(m(["Ctrl+Escape"], "ctrl+esc")).toBe(true);
    expect(m(["Shift+F6"], "shift+f6")).toBe(true);
    expect(m(["F5"], "f5")).toBe(true);
    // Plain words stay name searches.
    expect(parseShortcutQuery("save")).toBeNull();
    expect(parseShortcutQuery("go to file")).toBeNull();
    expect(parseShortcutQuery("")).toBeNull();
  });

  it("lists actions whose shortcut matches the typed text", () => {
    const run = () => {};
    const actions = [
      { id: "a.one", title: "Alpha", category: "File", run },
      { id: "a.two", title: "Beta", category: "File", run },
    ];
    const draft = { preset: "intellij-windows", overrides: { "a.one": ["Ctrl+Shift+N"], "a.two": ["Ctrl+N"] } };
    const keys = (nodes: ReturnType<typeof buildKeymapTree>): string[] =>
      nodes.flatMap((n) => (n.kind === "group" ? keys(n.children) : [n.key]));
    expect(keys(buildKeymapTree(actions, draft, "ctrl+shift+n", ""))).toEqual(["a.one"]);
    expect(keys(buildKeymapTree(actions, draft, "ctrl+n", ""))).toEqual(["a.two"]);
    expect(keys(buildKeymapTree(actions, draft, "Ctrl", "")).sort()).toEqual(["a.one", "a.two"]);
  });

  it("filters the keymap tree by name and by shortcut", () => {
    const run = () => {};
    const actions = [
      { id: "file.save", title: "Save All", category: "File", run },
      { id: "navigate.gotoFile", title: "Go to File…", category: "Navigate", run },
      { id: "internal.x", title: "Internal", hidden: true, run },
    ];
    const draft = { preset: "intellij-macos", overrides: {} };
    // Hidden from Search Everywhere but keymap-listed (Cut / Copy / Paste) still shows.
    const copy = { id: "edit.copy", title: "Copy", category: "Edit", hidden: true, keymap: true, run };
    const withCopy = buildKeymapTree([...actions, copy], draft, "copy", "");
    const edit = withCopy[0]!.kind === "group" ? withCopy[0]!.children[0] : undefined;
    expect(edit?.kind === "group" && edit.children.map((n) => n.key)).toEqual(["edit.copy"]);
    const all = buildKeymapTree(actions, draft, "", "");
    expect(all.map((n) => n.key)).toEqual(["grp:Main Menu"]);
    const menu = all[0]!.kind === "group" ? all[0]!.children : [];
    expect(menu.map((n) => n.key)).toEqual(["grp:Main Menu/File", "grp:Main Menu/Navigate"]);
    const byName = buildKeymapTree(actions, draft, "gofi", "");
    expect(byName[0]!.kind === "group" && byName[0]!.children.map((n) => n.key)).toEqual(["grp:Main Menu/Navigate"]);
    const byKeys = buildKeymapTree(actions, draft, "", "Meta+S");
    expect(byKeys).toHaveLength(1);
    const file = byKeys[0]!.kind === "group" ? byKeys[0]!.children[0] : undefined;
    expect(file?.kind === "group" && file.children[0]!.key).toBe("file.save");
  });
});

describe("action abbreviations", () => {
  it("adds trimmed abbreviations, allows shared ones, and removes them", () => {
    const base = {};
    expect(actionHasAbbreviation(base, "a.one", "cp")).toBe(false);
    const one = addAbbreviation(base, "a.one", "  cp  ");
    expect(one).toEqual({ "a.one": ["cp"] });
    expect(base).toEqual({});
    const two = addAbbreviation(one, "a.one", "picker");
    expect(two).toEqual({ "a.one": ["cp", "picker"] });
    expect(addAbbreviation(two, "a.one", " cp ")).toBe(two);
    expect(addAbbreviation(two, "a.one", "   ")).toBe(two);
    expect(actionHasAbbreviation(two, "a.one", "cp")).toBe(true);
    expect(actionHasAbbreviation(two, "a.one", "CP")).toBe(false);
    expect(actionHasAbbreviation(two, "a.two", "cp")).toBe(false);
    const shared = addAbbreviation(two, "a.two", "cp");
    expect(shared).toEqual({ "a.one": ["cp", "picker"], "a.two": ["cp"] });
    const removed = removeAbbreviation(shared, "a.one", "cp");
    expect(removed).toEqual({ "a.one": ["picker"], "a.two": ["cp"] });
    expect(removeAbbreviation(removed, "a.one", "picker")).toEqual({ "a.two": ["cp"] });
    expect(removeAbbreviation(shared, "a.one", "missing")).toBe(shared);
    expect(removeAbbreviation(shared, "a.missing", "cp")).toBe(shared);
  });

  it("matches abbreviations case-insensitively as substrings when filtering the keymap tree", () => {
    const run = () => {};
    const actions = [
      { id: "a.alpha", title: "Alpha", run },
      { id: "file.save", title: "Save All", category: "File", run },
      { id: "a.other", title: "Other Action", run },
    ];
    const draft = { preset: "intellij-macos", overrides: {} };
    const abbreviations = { "a.alpha": ["cp", "PickColor"], "stale.action": ["cp"] };
    const keys = (nodes: ReturnType<typeof buildKeymapTree>): string[] =>
      nodes.flatMap((n) => (n.kind === "group" ? keys(n.children) : [n.key]));
    expect(keys(buildKeymapTree(actions, draft, "cp", "", abbreviations))).toEqual(["a.alpha"]);
    expect(keys(buildKeymapTree(actions, draft, "PICKC", "", abbreviations))).toEqual(["a.alpha"]);
    expect(keys(buildKeymapTree(actions, draft, "save", "", abbreviations))).toEqual(["file.save"]);
    const [group] = buildKeymapTree(actions, draft, "cp", "", abbreviations);
    expect(group?.kind === "group" && group.children[0]).toMatchObject({
      kind: "action",
      abbreviations: ["cp", "PickColor"],
    });

    type KNode = ReturnType<typeof buildKeymapTree>[number];
    const actionsOf = (nodes: ReturnType<typeof buildKeymapTree>): KNode[] =>
      nodes.flatMap((n) => (n.kind === "group" ? actionsOf(n.children) : [n]));
    const all = actionsOf(buildKeymapTree(actions, draft, "", "", abbreviations));
    const alpha = all.find((n) => n.kind === "action" && n.key === "a.alpha");
    expect(alpha?.kind === "action" && alpha.abbreviations).toEqual(["cp", "PickColor"]);
    const save = all.find((n) => n.kind === "action" && n.key === "file.save");
    expect(save?.kind === "action" && save.abbreviations).toEqual([]);
  });
});

describe("keymap tree groups", () => {
  const run = () => {};
  it("places actions like IDEA: menu order, submenus after actions, other roots last", () => {
    const actions = [
      { id: "find.inFile", title: "Find…", category: "Find", run },
      { id: "edit.undo", title: "Undo", category: "Edit", run },
      { id: "file.save", title: "Save All", category: "File", run },
      { id: "debug.stepOver", title: "Step Over", category: "Debug", run },
      { id: "toolwindow.project", title: "Project", category: "Tool Windows", run },
      { id: "terminal.new", title: "New Terminal", category: "Terminal", run },
      { id: "plugin.hello.say", title: "Say Hello", category: "Hello", run },
      { id: "x.misc", title: "Misc", category: "Weird", run },
      { id: "editor.showHint", title: "Show Hint", run },
    ];
    const tree = buildKeymapTree(actions, { preset: "intellij-macos", overrides: {} }, "", "");
    expect(tree.map((n) => n.key)).toEqual([
      "grp:Main Menu",
      "grp:Editor Actions",
      "grp:Tool Windows",
      "grp:Other",
      "grp:Plugins",
    ]);
    const keys = (n: (typeof tree)[number]): string[] =>
      n.kind === "group" ? [n.key, ...n.children.flatMap(keys)] : [n.key];
    expect(keys(tree[0]!)).toEqual([
      "grp:Main Menu",
      "grp:Main Menu/File",
      "file.save",
      "grp:Main Menu/Edit",
      "edit.undo",
      "grp:Main Menu/Edit/Find",
      "find.inFile",
      "grp:Main Menu/Run",
      "grp:Main Menu/Run/Debugging Actions",
      "debug.stepOver",
    ]);
    expect(keys(tree[4]!)).toEqual([
      "grp:Plugins",
      "grp:Plugins/Hello",
      "plugin.hello.say",
      "grp:Plugins/Terminal",
      "terminal.new",
    ]);
    expect(groupPath({ id: "x.misc", category: "Weird" })).toEqual(["Other", "Weird"]);
  });
});

describe("user keymaps", () => {
  const draft: KeymapDraft = { preset: "vscode-macos", overrides: { "file.save": ["Ctrl+S"] } };

  it("duplicates, renames and deletes", () => {
    expect(copyName("macOS", {})).toBe("macOS copy");
    const dup = duplicateKeymap(draft, {}, "Mine");
    expect(dup.id).toBe("custom.mine");
    expect(dup.customs[dup.id]).toEqual({
      name: "Mine",
      parent: "vscode-macos",
      overrides: { "file.save": ["Ctrl+S"] },
    });
    expect(copyName("Mine", dup.customs)).toBe("Mine copy");
    expect(validateKeymapName("Mine", dup.customs)).toMatch(/already exists/);
    expect(validateKeymapName("Mine", dup.customs, dup.id)).toBeNull();
    expect(validateKeymapName("macOS", {})).toMatch(/already exists/);
    expect(validateKeymapName("  ", {})).toMatch(/empty/);
    expect(duplicateKeymap(draft, dup.customs, "mine!").id).toBe("custom.mine-2");
    const renamed = renameKeymap(dup.customs, dup.id, "Ours");
    expect(keymapName(dup.id, renamed)).toBe("Ours");
    expect(deleteKeymap(renamed, dup.id)).toEqual({ customs: {}, selected: "vscode-macos" });
  });

  it("edits target the selected keymap", () => {
    const customs = duplicateKeymap(draft, {}, "Mine").customs;
    expect(activeDraft("custom.mine", { "x.y": [] }, customs)).toEqual(draft);
    expect(activeDraft("intellij-macos", { "x.y": [] }, customs)).toEqual({
      preset: "intellij-macos",
      overrides: { "x.y": [] },
    });
    expect(activeDraft("custom.gone", {}, customs).preset).toBe(defaultPreset());
    const next = withCustomOverrides(customs, "custom.mine", {});
    expect(next["custom.mine"]!.overrides).toEqual({});
  });

  it("applies a user keymap as its parent preset plus its overrides", () => {
    applyKeymapSettings(
      "custom.mine",
      { "file.save": ["Meta+1"] },
      {
        "custom.mine": { name: "Mine", parent: "vscode-macos", overrides: { "file.save": ["Ctrl+S"] } },
      },
    );
    expect(useKeymap.getState().preset).toBe("vscode-macos");
    expect(bindingsFor("file.save")).toEqual(["Ctrl+S"]);
    applyKeymapSettings(defaultPreset(), {});
  });
});

describe("applyKeymapSettings", () => {
  afterEach(() => useKeymap.setState({ preset: defaultPreset(), overrides: {} }));

  it("ships the VS Code preset for every IntelliJ action id", () => {
    expect(PRESETS["vscode-macos"]).toBe(vscodeMacos);
    expect(Object.keys(intellijMacos).filter((id) => !(id in vscodeMacos))).toEqual([]);
    for (const keys of Object.values(vscodeMacos)) for (const k of keys) expect(isValidBinding(k)).toBe(true);
  });

  it("applies preset + overrides and validates input", () => {
    applyKeymapSettings("vscode-macos", { "file.save": ["ctrl+s", "Bogus+X", 7], "vcs.commit": "Meta+K" });
    expect(useKeymap.getState().preset).toBe("vscode-macos");
    expect(bindingsFor("file.save")).toEqual(["Ctrl+S"]);
    expect(bindingsFor("navigate.gotoFile")).toEqual(["Meta+P"]);
    expect(useKeymap.getState().overrides["vcs.commit"]).toBeUndefined();

    applyKeymapSettings("no-such-preset", null);
    expect(useKeymap.getState()).toMatchObject({ preset: defaultPreset(), overrides: {} });
    expect(bindingsFor("navigate.gotoFile")).toEqual(["Meta+Shift+O"]);
  });

  it("suspends the dispatcher while recording", async () => {
    const run = vi.fn();
    registerAction({ id: "t.suspend", title: "t", run });
    applyKeymapSettings(defaultPreset(), { "t.suspend": ["Meta+Y"] });
    const uninstall = installKeyboardDispatcher(window);
    const press = () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyY", key: "y", metaKey: true }));
    const resume = suspendKeyboardDispatch();
    press();
    await Promise.resolve();
    expect(run).not.toHaveBeenCalled();
    resume();
    resume();
    press();
    await Promise.resolve();
    expect(run).toHaveBeenCalledOnce();
    uninstall();
  });
});
