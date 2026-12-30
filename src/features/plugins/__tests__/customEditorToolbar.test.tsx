import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { PluginEditor, PluginInfo, UiContribution } from "@/bindings";
import { setContext } from "@/platform/context";
import { setLocale } from "@/platform/i18n";
import { textEditorWrapperFor, useMenuSlotItems, useTextEditorWrappers } from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { providePluginEditorContext } from "../editorContext";
import { defineBuiltinUiPoints } from "../points";
import { clearUiContributions, syncUiContributions } from "../projection";
import { usePlugins } from "../store";

vi.mock("../views/customEditor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../views/customEditor")>();
  return {
    ...actual,
    CustomEditorPreview: ({ decl, path }: { decl: { title: string }; path: string }) => (
      <div data-testid="custom-preview">{`${decl.title}: ${path}`}</div>
    ),
  };
});

const RUN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path data-run-svg="1" d="M4 3l9 5-9 5z"/></svg>';
const PLUGIN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle data-plugin-svg="1" cx="8" cy="8" r="5"/></svg>';

let undefinePoints: () => void = () => {};
let stopEditorCtx: () => void = () => {};

const basePlugin = (extra: Partial<PluginInfo> = {}): PluginInfo =>
  ({
    id: "leetcode",
    name: "LeetCode Runner",
    version: "1.0.0",
    status: "active",
    enabled: true,
    icon: { light: PLUGIN_SVG, dark: null },
    capabilities: [],
    warnings: [],
    ...extra,
  }) as PluginInfo;

beforeEach(() => {
  undefinePoints = defineBuiltinUiPoints();
  setContext("editorLang", "python");
  setContext("plugin.leetcode.ready", true);
  setContext("toolWindowFocus", false);
});

afterEach(async () => {
  cleanup();
  stopEditorCtx();
  stopEditorCtx = () => {};
  clearUiContributions();
  undefinePoints();
  setPluginsBackend(null);
  usePlugins.setState({ plugins: [], ui: [] });
  setContext("editorLang", undefined);
  setContext("plugin.leetcode.ready", undefined);
  setContext("toolWindowFocus", false);
  await setLocale("en");
});

describe("custom editor layout", () => {
  it("opens new tabs in the layout chosen last for that custom editor", async () => {
    localStorage.clear();
    setPluginsBackend(createMemoryPluginsBackend([]));
    const editor = (id: string, layout: string): UiContribution => ({
      pluginId: "leetcode",
      point: "customEditors",
      key: id,
      decl: { id, title: id, patterns: [`*.${id}`], priority: "default", layout, web: "web/index.html" },
    });
    const contributions = [editor("axaml", "split"), editor("other", "preview")];
    const plugins = [basePlugin()];
    usePlugins.setState({ plugins, ui: contributions });
    syncUiContributions(contributions, plugins);
    const open = (path: string, tabId: string) => {
      const Wrapper = textEditorWrapperFor(useTextEditorWrappers.getState().wrappers, path)!.component;
      const { container } = render(
        <Wrapper path={path} tabId={tabId}>
          <textarea aria-label="Text editor" />
        </Wrapper>,
      );
      const button = (name: string) =>
        [...container.querySelectorAll("button")].find(
          (b) => b.title === name || b.getAttribute("aria-label") === name,
        )!;
      return { button, pressed: (name: string) => button(name).getAttribute("aria-pressed") === "true" };
    };

    const first = open("/ws/a.axaml", "layout-1");
    const second = open("/ws/b.axaml", "layout-2");
    expect(first.pressed("Editor and axaml")).toBe(true);
    fireEvent.click(first.button("Editor Only"));
    expect(first.pressed("Editor Only")).toBe(true);
    expect(second.pressed("Editor and axaml")).toBe(true);
    expect(open("/ws/c.axaml", "layout-3").pressed("Editor Only")).toBe(true);
    expect(open("/ws/d.other", "layout-4").pressed("other Only")).toBe(true);
    expect(localStorage.getItem("openidea.plugins.customEditorLayout.leetcode/axaml")).toBe("editor");
  });
});

describe("customEditor.toolbar", () => {
  it("renders buttons above the text half, loads SVG/fallback icons, honors when, and runs with editor context", async () => {
    const editor: PluginEditor = {
      path: "/ws/two_sum.problem.py",
      language: "python",
      selections: [{ start: { line: 2, col: 4 }, end: { line: 2, col: 4 } }],
      visibleLines: [0, 20],
    };
    stopEditorCtx = providePluginEditorContext(() => editor);
    const runCommand = vi.fn().mockResolvedValue(null);
    const assets = vi.fn(async (_pluginId: string, prefix: string) =>
      prefix === "commandIcon/run" ? ([["commandIcon/run", RUN_SVG]] as [string, string][]) : [],
    );
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand, assets });

    const contributions: UiContribution[] = [
      {
        pluginId: "leetcode",
        point: "commands",
        key: "run",
        decl: { id: "run", title: "Run Solution", icon: "icons/run.svg" },
      },
      {
        pluginId: "leetcode",
        point: "commands",
        key: "submit",
        decl: { id: "submit", title: "Submit Solution", icon: "check" },
      },
      {
        pluginId: "leetcode",
        point: "commands",
        key: "testcase",
        decl: { id: "testcase", title: "Refresh" },
      },
      {
        pluginId: "leetcode",
        point: "customEditors",
        key: "statement",
        decl: {
          id: "statement",
          title: "Statement",
          patterns: ["*.problem.py"],
          priority: "default",
          layout: "split",
          web: "web/index.html",
        },
      },
      {
        pluginId: "leetcode",
        point: "customEditors",
        key: "other",
        decl: {
          id: "other",
          title: "Other",
          patterns: ["*.other.py"],
          priority: "default",
          layout: "split",
          web: "web/index.html",
        },
      },
      {
        pluginId: "leetcode",
        point: "menus",
        key: "customEditor.toolbar/statement/run",
        decl: { menu: "customEditor.toolbar", view: "statement", command: "run" },
      },
      {
        pluginId: "leetcode",
        point: "menus",
        key: "customEditor.toolbar/statement/submit",
        decl: {
          menu: "customEditor.toolbar",
          view: "statement",
          command: "submit",
          when: "plugin.leetcode.ready",
        },
      },
      {
        pluginId: "leetcode",
        point: "menus",
        key: "customEditor.toolbar/statement/testcase",
        decl: { menu: "customEditor.toolbar", view: "statement", command: "testcase" },
      },
      {
        pluginId: "leetcode",
        point: "menus",
        key: "customEditor.toolbar/other/submit",
        decl: { menu: "customEditor.toolbar", view: "other", command: "submit" },
      },
    ];
    const plugins = [basePlugin()];
    usePlugins.setState({ plugins, ui: contributions });
    syncUiContributions(contributions, plugins);

    // Must not pollute editor.title.
    expect(useMenuSlotItems.getState().slots["editor.title"] ?? []).toEqual([]);

    const wrapper = textEditorWrapperFor(useTextEditorWrappers.getState().wrappers, "/ws/two_sum.problem.py");
    expect(wrapper).toBeDefined();
    const Wrapper = wrapper!.component;
    const TabActions = wrapper!.tabActions!;

    // Plugin titles remain verbatim even under a non-English UI locale ("Refresh" stays "Refresh").
    await setLocale("zh");

    render(
      <>
        <TabActions path="/ws/two_sum.problem.py" tabId="tab-1" />
        <Wrapper path="/ws/two_sum.problem.py" tabId="tab-1" actionsInTabs>
          <textarea data-testid="text-editor" aria-label="Text editor" />
        </Wrapper>
      </>,
    );

    const runBtn = screen.getByRole("button", { name: "Run Solution" });
    const submitBtn = screen.getByRole("button", { name: "Submit Solution" });
    const fallbackBtn = screen.getByRole("button", { name: "Refresh" });
    const editorEl = screen.getByTestId("text-editor");

    // Strip sits directly above the text editor inside the editor half.
    const toolbar = runBtn.closest('[role="toolbar"]')!;
    expect(toolbar.compareDocumentPosition(editorEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(runBtn.getAttribute("data-tooltip")).toBe("Run Solution");
    expect(submitBtn.getAttribute("data-tooltip")).toBe("Submit Solution");
    expect(fallbackBtn.getAttribute("data-tooltip")).toBe("Refresh");

    // Package SVG icon loads asynchronously for `run`, while `testcase` falls back to the plugin icon.
    await vi.waitFor(() => expect(runBtn.querySelector('[data-run-svg="1"]')).not.toBeNull());
    expect(fallbackBtn.querySelector('[data-plugin-svg="1"]')).not.toBeNull();

    // Clicking runs the command with the same editor context as editor.title and preserves focus.
    editorEl.focus();
    fireEvent.mouseDown(runBtn);
    fireEvent.click(runBtn);
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledWith("leetcode", "run", null, editor, []));
    expect(document.activeElement).toBe(editorEl);

    // Honoring `when` clauses hides/shows buttons reactively.
    act(() => setContext("plugin.leetcode.ready", false));
    expect(screen.queryByRole("button", { name: "Submit Solution" })).toBeNull();
    expect(screen.getByRole("button", { name: "Run Solution" })).toBeTruthy();

    // Switching to Preview Only hides the toolbar; Editor Only keeps it visible.
    fireEvent.click(screen.getByRole("button", { name: /仅Statement|Statement Only/ }));
    expect(screen.queryByRole("button", { name: "Run Solution" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /仅编辑器|Editor Only/ }));
    expect(screen.getByRole("button", { name: "Run Solution" })).toBeTruthy();
  });

  it("omits the toolbar strip when starting in preview-only mode or when no buttons are visible", () => {
    const contributions: UiContribution[] = [
      {
        pluginId: "leetcode",
        point: "commands",
        key: "run",
        decl: { id: "run", title: "Run Solution", icon: "run" },
      },
      {
        pluginId: "leetcode",
        point: "customEditors",
        key: "preview-only",
        decl: {
          id: "preview-only",
          title: "Preview",
          patterns: ["*.prev"],
          priority: "default",
          layout: "preview",
          web: "web/index.html",
        },
      },
      {
        pluginId: "leetcode",
        point: "customEditors",
        key: "bare-split",
        decl: {
          id: "bare-split",
          title: "Bare",
          patterns: ["*.bare"],
          priority: "default",
          layout: "split",
          web: "web/index.html",
        },
      },
      {
        pluginId: "leetcode",
        point: "menus",
        key: "customEditor.toolbar/preview-only/run",
        decl: { menu: "customEditor.toolbar", view: "preview-only", command: "run" },
      },
      {
        pluginId: "leetcode",
        point: "menus",
        key: "customEditor.toolbar/bare-split/run",
        decl: {
          menu: "customEditor.toolbar",
          view: "bare-split",
          command: "run",
          when: "plugin.leetcode.ready",
        },
      },
    ];
    const plugins = [basePlugin()];
    usePlugins.setState({ plugins, ui: contributions });
    syncUiContributions(contributions, plugins);

    // Starts in preview-only: toolbar hidden until switched to split.
    const previewWrapper = textEditorWrapperFor(useTextEditorWrappers.getState().wrappers, "/ws/doc.prev")!;
    const PreviewComponent = previewWrapper.component;
    const PreviewActions = previewWrapper.tabActions!;
    const { unmount } = render(
      <>
        <PreviewActions path="/ws/doc.prev" tabId="tab-prev" />
        <PreviewComponent path="/ws/doc.prev" tabId="tab-prev" actionsInTabs>
          <div data-testid="editor" />
        </PreviewComponent>
      </>,
    );
    expect(screen.queryByRole("button", { name: "Run Solution" })).toBeNull();
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Editor and Preview" }));
    expect(screen.getByRole("button", { name: "Run Solution" })).toBeTruthy();
    // The split's halves resize by dragging the divider between them (#8551).
    expect(screen.getByRole("separator", { name: "Resize Preview" })).toBeTruthy();
    unmount();

    // When all toolbar items are hidden by `when`, no empty toolbar strip is rendered.
    setContext("plugin.leetcode.ready", false);
    const bareWrapper = textEditorWrapperFor(useTextEditorWrappers.getState().wrappers, "/ws/doc.bare")!;
    const BareComponent = bareWrapper.component;
    render(
      <BareComponent path="/ws/doc.bare" tabId="tab-bare" actionsInTabs>
        <div data-testid="editor" />
      </BareComponent>,
    );
    expect(screen.queryByRole("toolbar")).toBeNull();
  });
});
