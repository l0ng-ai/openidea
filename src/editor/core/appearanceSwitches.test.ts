import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextKeys } from "@/platform/context";
import type { EditorSlot } from "./model/slot";

let activeSlot: Partial<EditorSlot> | null = null;
vi.mock("./controller", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  editorController: () => ({ activeSlot }),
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

let dispose: () => void;
beforeAll(() => {
  dispose = registerEditorActions();
});
afterAll(() => dispose());
afterEach(() => {
  activeSlot = null;
  useProject.setState({ settings: null });
  useContextKeys.setState({}, true);
  vi.clearAllMocks();
});

const switches = [
  { id: "editor.toggleLineNumbers", key: "editor.appearance.lineNumbers", title: "Show Line Numbers", on: true },
  { id: "editor.toggleIndentGuides", key: "editor.appearance.indentGuides", title: "Show Indent Guides", on: true },
  { id: "editor.toggleStickyLines", key: "editor.stickyScroll", title: "Show Sticky Lines", on: true },
  { id: "editor.toggleWhitespaces", key: "editor.showWhitespace", title: "Show Whitespaces", on: false },
];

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
