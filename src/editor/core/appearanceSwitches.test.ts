import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextKeys } from "@/platform/context";
import type { EditorSlot as EditorSlotType } from "./model/slot";
import type { DocModel } from "./model/document";

let activeSlot: Partial<EditorSlotType> | null = null;
let activeManager: { resetRenderedDocs(): void } | null = null;
vi.mock("./controller", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  editorController: () => ({ activeSlot, manager: activeManager }),
}));

/** Writes the dotted key into the current settings, as the host does. */
const ipc = vi.hoisted(() => ({
  settingsSet: vi.fn(async (_scope: string, key: string, value: string) => {
    const { useProject } = await import("@/platform/project");
    const settings = structuredClone(useProject.getState().settings ?? {}) as Record<string, unknown>;
    const path = key.split(".");
    let node = settings;
    for (const part of path.slice(0, -1)) node = (node[part] ??= {}) as Record<string, unknown>;
    node[path.at(-1)!] = JSON.parse(value);
    return { status: "ok" as const, data: settings };
  }),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const { actionToggled, executeAction, getAction } = await import("@/platform/actions");
const { registerEditorActions } = await import("./actions");
const { gutterMenuItems } = await import("./gutterMenu");
const { useProject } = await import("@/platform/project");
const { resolveActionId } = await import("@/features/vim/rc");
const { createMemoryBackend } = await import("./backend");
const { DocumentManager } = await import("./model/document");
const { EditorSlot } = await import("./model/slot");
const { gutterIconsOn, localAppearanceField } = await import("./cm/prefs");
const { renderDocComments } = await import("./cm/renderedDocs");
const { DEFAULT_SETTINGS } = await import("@/features/settings/model/schema");
const { resetDistractionFree } = await import("@/workbench/distractionFree");
const { clearBreadcrumbOverrides, pruneBreadcrumbOverrides, useBreadcrumbOverrides } = await import("./breadcrumbs");

let dispose: () => void;
beforeAll(() => {
  dispose = registerEditorActions();
});
afterAll(() => dispose());
afterEach(() => {
  activeSlot = null;
  activeManager = null;
  clearBreadcrumbOverrides();
  useProject.setState({ settings: null });
  useContextKeys.setState({}, true);
  resetDistractionFree();
  vi.clearAllMocks();
});

const switches = [
  { id: "editor.toggleLineNumbers", key: "editor.appearance.lineNumbers", title: "Show Line Numbers", on: true },
  { id: "editor.toggleIndentGuides", key: "editor.appearance.indentGuides", title: "Show Indent Guides", on: true },
  { id: "editor.toggleStickyLines", key: "editor.stickyScroll", title: "Show Sticky Lines", on: true },
  { id: "editor.toggleWhitespaces", key: "editor.showWhitespace", title: "Show Whitespaces", on: false },
];

describe("color scheme toggle actions", () => {
  it("toggles rainbow YAML keys without changing rainbow brackets", async () => {
    const action = getAction("editor.toggleRainbowYamlKeys");
    expect(action?.title).toBe("Rainbow YAML Keys");
    expect(action?.category).toBe("Editor");
    expect(action?.keywords).toEqual(["yaml keys", "mapping depth", "color scheme"]);
    expect(actionToggled(action)).toBe(false);
    expect(actionToggled(getAction("editor.toggleRainbowBrackets"))).toBe(false);

    expect(await executeAction("editor.toggleRainbowYamlKeys")).toBe(true);
    expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", "editor.rainbowYamlKeys", "true");
    expect(actionToggled(action)).toBe(true);
    expect(actionToggled(getAction("editor.toggleRainbowBrackets"))).toBe(false);

    await executeAction("editor.toggleRainbowYamlKeys");
    expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", "editor.rainbowYamlKeys", "false");
    expect(actionToggled(action)).toBe(false);
  });
});

describe("editor appearance toggle actions", () => {
  it.each(switches)("$title flips the global setting both ways", async ({ id, key, title, on }) => {
    const action = getAction(id);
    expect(action?.title).toBe(title);
    expect(action?.category).toBe("View");
    expect(actionToggled(action)).toBe(on);

    expect(await executeAction(id)).toBe(true);
    expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", key, String(!on));
    expect(actionToggled(action)).toBe(!on);

    await executeAction(id);
    expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", key, String(on));
    expect(actionToggled(action)).toBe(on);
    expect(ipc.settingsSet).toHaveBeenCalledTimes(2);
  });

  it("reads the saved value, not the default", () => {
    useProject.setState({
      settings: { editor: { stickyScroll: false, showWhitespace: true, appearance: { lineNumbers: false } } } as never,
    });
    expect(actionToggled(getAction("editor.toggleStickyLines"))).toBe(false);
    expect(actionToggled(getAction("editor.toggleWhitespaces"))).toBe(true);
    expect(actionToggled(getAction("editor.toggleLineNumbers"))).toBe(false);
    expect(actionToggled(getAction("editor.toggleIndentGuides"))).toBe(true);
  });

  it("maps IDEA's gutter Appearance actions", () => {
    expect(resolveActionId("EditorGutterToggleGlobalLineNumbers")).toBe("editor.toggleLineNumbers");
    expect(resolveActionId("EditorGutterToggleGlobalIndentLines")).toBe("editor.toggleIndentGuides");
    expect(resolveActionId("EditorGutterToggleGlobalStickyLines")).toBe("editor.toggleStickyLines");
    expect(resolveActionId("EditorStickyLinesDisableForLang")).toBe("editor.disableStickyLinesForLanguage");
    expect(resolveActionId("EditorToggleShowLineNumbers")).toBe("editor.toggleLocalLineNumbers");
    expect(resolveActionId("EditorToggleShowWhitespaces")).toBe("editor.toggleLocalWhitespaces");
    expect(resolveActionId("EditorToggleShowGutterIcons")).toBe("editor.toggleLocalGutterIcons");
    expect(resolveActionId("EditorToggleShowIndentLines")).toBe("editor.toggleLocalIndentGuides");
  });
});

describe("active editor appearance toggles", () => {
  const source =
    "export function outer() {\n    function inner() {\n        return 1;\n    }\n    return inner();\n}\n";
  const path = "/p/local-appearance.ts";
  const otherPath = "/p/local-appearance-other.ts";
  const controls = [
    {
      key: "lineNumbers",
      id: "editor.toggleLocalLineNumbers",
      alias: "EditorToggleShowLineNumbers",
      title: "Show Line Numbers",
    },
    {
      key: "whitespaces",
      id: "editor.toggleLocalWhitespaces",
      alias: "EditorToggleShowWhitespaces",
      title: "Show Whitespaces",
    },
    {
      key: "gutterIcons",
      id: "editor.toggleLocalGutterIcons",
      alias: "EditorToggleShowGutterIcons",
      title: "Show Gutter Icons",
    },
    {
      key: "indentGuides",
      id: "editor.toggleLocalIndentGuides",
      alias: "EditorToggleShowIndentLines",
      title: "Show Indent Guides",
    },
  ] as const;
  type RenderedAppearance = Record<(typeof controls)[number]["key"], boolean>;

  let manager: InstanceType<typeof DocumentManager> | undefined;
  const slots = new Set<EditorSlotType>();
  const models = new Set<DocModel>();
  const parents: HTMLElement[] = [];

  const setGlobalAppearance = (value: RenderedAppearance) => {
    const current = useProject.getState().settings ?? DEFAULT_SETTINGS;
    useProject.setState({
      settings: {
        ...current,
        editor: {
          ...current.editor,
          showWhitespace: value.whitespaces,
          showGutterIcons: value.gutterIcons,
          appearance: {
            ...current.editor?.appearance,
            lineNumbers: value.lineNumbers,
            indentGuides: value.indentGuides,
          },
        },
      },
    });
  };

  const rendered = (slot: EditorSlotType): RenderedAppearance => {
    const view = slot.view;
    if (!view) throw new Error("editor is not mounted");
    return {
      lineNumbers: !!view.dom.querySelector(".cm-lineNumbers"),
      whitespaces: !!view.dom.querySelector(".cm-highlightSpace"),
      gutterIcons: !view.dom.classList.contains("cm-openidea-hideGutter-run"),
      indentGuides: !!view.contentDOM.querySelector(".cm-openidea-guides"),
    };
  };

  const openSlot = async (file = path) => {
    manager ??= new DocumentManager(createMemoryBackend({ [path]: source, [otherPath]: source }), {
      settings: () => useProject.getState().settings,
      notify: vi.fn(),
    });
    activeManager = manager;
    const model = await manager.acquire(file);
    models.add(model);
    const slot = new EditorSlot(model, `${file}-${slots.size}`, {
      onFocus: vi.fn(),
      onBlur: vi.fn(),
      onSelection: vi.fn(),
      onUserEdit: vi.fn(),
      onContextMenu: vi.fn(),
    });
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    parents.push(parent);
    slots.add(slot);
    slot.mount(parent);
    return slot;
  };

  beforeEach(() => {
    setGlobalAppearance({ lineNumbers: true, whitespaces: false, gutterIcons: true, indentGuides: true });
    useContextKeys.setState({ textEditorActive: true });
  });

  afterEach(() => {
    activeSlot = null;
    for (const slot of slots) slot.dispose();
    slots.clear();
    for (const model of models) model.dispose();
    models.clear();
    manager?.stop();
    manager = undefined;
    parents.splice(0).forEach((parent) => parent.remove());
  });

  it.each(controls)("$title reports effective state and changes only the active split", async (control) => {
    const first = await openSlot();
    const second = await openSlot();
    expect(second.model).toBe(first.model);
    activeSlot = first;
    const initial = rendered(second);
    const settingsBefore = structuredClone(useProject.getState().settings);
    const action = getAction(control.id);

    expect(action).toMatchObject({ title: control.title, category: "View", when: "textEditorActive" });
    expect(resolveActionId(control.alias)).toBe(control.id);
    expect(actionToggled(action)).toBe(initial[control.key]);

    expect(await executeAction(control.id)).toBe(true);
    expect(first.currentState().field(localAppearanceField)).toEqual({ [control.key]: !initial[control.key] });
    expect(rendered(first)[control.key]).toBe(!initial[control.key]);
    expect(rendered(second)).toEqual(initial);
    expect(actionToggled(action)).toBe(!initial[control.key]);
    expect(useProject.getState().settings).toEqual(settingsBefore);
    expect(ipc.settingsSet).not.toHaveBeenCalled();

    activeSlot = second;
    expect(actionToggled(action)).toBe(initial[control.key]);
    activeSlot = first;
    expect(await executeAction(control.id)).toBe(true);
    expect(rendered(first)[control.key]).toBe(initial[control.key]);
    expect(rendered(second)).toEqual(initial);
  });

  it("keeps overrides across reconfiguration while untouched editors follow global changes", async () => {
    const first = await openSlot();
    const second = await openSlot();
    activeSlot = first;
    const initial = rendered(second);
    expect(await Promise.all(controls.map((control) => executeAction(control.id)))).toEqual(controls.map(() => true));
    const local = rendered(first);

    setGlobalAppearance(local);
    manager!.applySettings();
    expect(rendered(first)).toEqual(local);
    expect(rendered(second)).toEqual(local);

    setGlobalAppearance(initial);
    manager!.applySettings();
    expect(rendered(first)).toEqual(local);
    expect(rendered(second)).toEqual(initial);
    activeSlot = second;
    for (const control of controls) expect(actionToggled(getAction(control.id))).toBe(initial[control.key]);
    activeSlot = first;
    for (const control of controls) expect(actionToggled(getAction(control.id))).toBe(local[control.key]);
  });

  it("toggles rendered doc comments globally and clears every open document's override", async () => {
    const first = await openSlot();
    const second = await openSlot(otherPath);
    activeSlot = first;
    first.model.toggleRenderedDocs();
    second.model.toggleRenderedDocs();
    second.model.toggleRenderedDocs();
    expect(first.model.renderedDocsOn()).toBe(true);
    expect(second.model.renderedDocsOn()).toBe(false);

    const action = getAction("editor.toggleRenderedDocsForAll");
    expect(action).toMatchObject({ title: "Render All Doc Comments", category: "View" });
    expect(resolveActionId("ToggleRenderedDocPresentationForAll")).toBe("editor.toggleRenderedDocsForAll");
    expect(actionToggled(action)).toBe(false);

    expect(await executeAction("editor.toggleRenderedDocsForAll")).toBe(true);
    expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", "editor.appearance.renderDocComments", "true");
    expect(actionToggled(action)).toBe(true);
    expect(first.model.renderedDocsOverride).toBeNull();
    expect(second.model.renderedDocsOverride).toBeNull();
    expect(first.currentState().facet(renderDocComments)).toBe(true);
    expect(second.currentState().facet(renderDocComments)).toBe(true);

    expect(await executeAction("editor.toggleRenderedDocsForAll")).toBe(true);
    expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", "editor.appearance.renderDocComments", "false");
    expect(actionToggled(action)).toBe(false);
    expect(first.currentState().facet(renderDocComments)).toBe(false);
    expect(second.currentState().facet(renderDocComments)).toBe(false);
  });

  it("lets a local Gutter Icons override enable providers while the global setting is off", async () => {
    setGlobalAppearance({ lineNumbers: true, whitespaces: false, gutterIcons: false, indentGuides: true });
    const first = await openSlot();
    const second = await openSlot();
    activeSlot = first;
    expect(gutterIconsOn(first.currentState(), "run")).toBe(false);
    expect(gutterIconsOn(second.currentState(), "run")).toBe(false);

    expect(await executeAction("editor.toggleLocalGutterIcons")).toBe(true);
    expect(gutterIconsOn(first.currentState(), "run")).toBe(true);
    expect(gutterIconsOn(second.currentState(), "run")).toBe(false);
    expect(rendered(first).gutterIcons).toBe(true);
    expect(rendered(second).gutterIcons).toBe(false);
  });

  it("does not run without an active text editor", async () => {
    useContextKeys.setState({ textEditorActive: true });
    expect(await Promise.all(controls.map((control) => executeAction(control.id)))).toEqual(controls.map(() => false));
    await openSlot();
    useContextKeys.setState({ textEditorActive: false });
    expect(await Promise.all(controls.map((control) => executeAction(control.id)))).toEqual(controls.map(() => false));
    expect(ipc.settingsSet).not.toHaveBeenCalled();
  });
});

describe("Show Breadcrumbs action", () => {
  const id = "editor.toggleBreadcrumbs";
  const activate = (tabId: string, language = "typescript") => {
    activeSlot = { disposed: false, tabId, model: { info: { id: language } } } as never;
  };
  const setBreadcrumbs = (show: boolean, disabledLanguages: string[] = []) => {
    useProject.setState({
      settings: { editor: { breadcrumbs: { show, placement: "bottom", disabledLanguages } } } as never,
    });
  };

  beforeEach(() => {
    setBreadcrumbs(true);
    useContextKeys.setState({ textEditorActive: true });
  });

  it("is a View action mapped from IDEA", () => {
    expect(getAction(id)).toMatchObject({
      title: "Show Breadcrumbs",
      description: "Toggle display of the Breadcrumbs bar in the current editor.",
      category: "View",
      when: "textEditorActive",
    });
    expect(resolveActionId("EditorToggleShowBreadcrumbs")).toBe(id);
  });

  it("changes only the active editor and leaves global settings untouched", async () => {
    activate("t1");
    const settings = structuredClone(useProject.getState().settings);
    const action = getAction(id);
    expect(actionToggled(action)).toBe(true);
    expect(await executeAction(id)).toBe(true);
    expect(actionToggled(action)).toBe(false);
    expect(useBreadcrumbOverrides.getState()).toEqual({ t1: false });
    expect(useProject.getState().settings).toEqual(settings);
    expect(ipc.settingsSet).not.toHaveBeenCalled();

    activate("t2");
    expect(actionToggled(action)).toBe(true);
    expect(await executeAction(id)).toBe(true);
    expect(useBreadcrumbOverrides.getState()).toEqual({ t1: false, t2: false });
    activate("t1");
    expect(await executeAction(id)).toBe(true);
    expect(useBreadcrumbOverrides.getState()).toEqual({ t1: true, t2: false });
  });

  it("lets a forced value override the global setting and disabled language", async () => {
    setBreadcrumbs(false, ["typescript"]);
    activate("t1");
    const action = getAction(id);
    expect(actionToggled(action)).toBe(false);
    expect(await executeAction(id)).toBe(true);
    expect(actionToggled(action)).toBe(true);
    activate("t2");
    expect(actionToggled(action)).toBe(false);
  });

  it("keeps the override while untouched editors follow global changes", async () => {
    setBreadcrumbs(false);
    activate("t1");
    expect(await executeAction(id)).toBe(true);
    setBreadcrumbs(true);
    expect(actionToggled(getAction(id))).toBe(true);
    activate("t2");
    expect(actionToggled(getAction(id))).toBe(true);
    setBreadcrumbs(false);
    expect(actionToggled(getAction(id))).toBe(false);
    activate("t1");
    expect(actionToggled(getAction(id))).toBe(true);
  });

  it("does not run without an active text editor", async () => {
    expect(await executeAction(id)).toBe(false);
    activate("t1");
    useContextKeys.setState({ textEditorActive: false });
    expect(await executeAction(id)).toBe(false);
    expect(useBreadcrumbOverrides.getState()).toEqual({});
  });

  it("drops overrides for closed editors and when the session stops", () => {
    useBreadcrumbOverrides.setState({ t1: false, t2: true }, true);
    pruneBreadcrumbOverrides(new Set(["t1"]));
    expect(useBreadcrumbOverrides.getState()).toEqual({ t1: false });
    clearBreadcrumbOverrides();
    expect(useBreadcrumbOverrides.getState()).toEqual({});
  });
});

describe("Disable Sticky Lines for Language", () => {
  const id = "editor.disableStickyLinesForLanguage";
  const key = "editor.codeEditing.stickyLinesDisabledLanguages";
  const typescript = { id: "typescript", name: "TypeScript" };
  const activate = (info: { id: string; name: string } | undefined) => {
    activeSlot = { disposed: false, model: { info } } as never;
  };
  const setEditorSettings = (disabledLanguages: string[], stickyScroll = true) => {
    useProject.setState({
      settings: { editor: { stickyScroll, codeEditing: { stickyLinesDisabledLanguages: disabledLanguages } } } as never,
    });
  };

  beforeEach(() => useContextKeys.setState({ textEditorActive: true }));

  it("is a View action mapped from IDEA", () => {
    expect(getAction(id)).toMatchObject({ title: "Disable Sticky Lines for Language", category: "View" });
    expect(resolveActionId("EditorStickyLinesDisableForLang")).toBe(id);
  });

  it("is unavailable when global sticky lines are off", async () => {
    activate(typescript);
    setEditorSettings(["python"], false);
    expect(await executeAction(id)).toBe(false);
    expect(ipc.settingsSet).not.toHaveBeenCalled();
  });

  it("is unavailable without a known active document language", async () => {
    setEditorSettings(["python"]);
    expect(await executeAction(id)).toBe(false);
    activate(undefined);
    expect(await executeAction(id)).toBe(false);
    expect(ipc.settingsSet).not.toHaveBeenCalled();
  });

  it("writes the current language id once while preserving other disabled languages", async () => {
    activate(typescript);
    setEditorSettings(["python", "go"]);

    expect(await executeAction(id)).toBe(true);
    expect(ipc.settingsSet).toHaveBeenCalledTimes(1);
    expect(ipc.settingsSet).toHaveBeenCalledWith("global", key, JSON.stringify(["python", "go", "typescript"]));
    expect(useProject.getState().settings?.editor).toMatchObject({
      stickyScroll: true,
      codeEditing: { stickyLinesDisabledLanguages: ["python", "go", "typescript"] },
    });
  });

  it("is idempotent across repeated execution", async () => {
    activate(typescript);
    setEditorSettings(["python"]);

    expect(await executeAction(id)).toBe(true);
    expect(await executeAction(id)).toBe(true);
    expect(ipc.settingsSet).toHaveBeenCalledTimes(1);
    expect(ipc.settingsSet).toHaveBeenCalledWith("global", key, JSON.stringify(["python", "typescript"]));
  });

  it("leaves the global Show Sticky Lines toggle independent", async () => {
    activate(typescript);
    setEditorSettings(["python"]);
    const globalToggle = getAction("editor.toggleStickyLines");

    await executeAction(id);
    expect(actionToggled(globalToggle)).toBe(true);
    await executeAction("editor.toggleStickyLines");
    expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", "editor.stickyScroll", "false");
    expect(actionToggled(globalToggle)).toBe(false);
    expect(useProject.getState().settings?.editor).toMatchObject({
      codeEditing: { stickyLinesDisabledLanguages: ["python", "typescript"] },
    });
    expect(await executeAction(id)).toBe(false);
  });
});

describe("gutter Appearance menu", () => {
  const slot = {
    model: { path: "/p/a.ts", softWrapOn: () => false, renderedDocsOn: () => false },
    currentState: () => ({ doc: { toString: () => "" } }),
  };
  const appearance = () => {
    const items = gutterMenuItems(slot as never, 1) as { label?: string; submenu?: unknown[] }[];
    return items.find((i) => i.label === "Appearance")!.submenu as {
      label: string;
      checked?: boolean;
      run?: () => void;
    }[];
  };

  it("lists Show Sticky Lines after Show Indent Guides, checked by default", () => {
    const labels = appearance().map((i) => i.label);
    expect(labels.slice(0, 6)).toEqual([
      "Show Line Numbers",
      "Show Gutter Icons",
      "Show Folding Outline",
      "Show Indent Guides",
      "Show Sticky Lines",
      "Show Whitespaces",
    ]);
    expect(appearance().find((i) => i.label === "Show Sticky Lines")?.checked).toBe(true);
  });

  it("switches the same setting as the action", async () => {
    appearance().find((i) => i.label === "Show Sticky Lines")!.run!();
    await vi.waitFor(() => expect(ipc.settingsSet).toHaveBeenCalledWith("global", "editor.stickyScroll", "false"));
    await vi.waitFor(() => expect(actionToggled(getAction("editor.toggleStickyLines"))).toBe(false));
  });
});
