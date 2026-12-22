import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { AgentEntry, AgentTask } from "@/bindings";
import { _addEditor, _removeEditor, type EditorDocContext } from "@/editor/api";
import { fontZoom as cmFontZoom, resetAllEditorsFontZoom } from "@/editor/core/cm/prefs";
import type { EditorSlot } from "@/editor/core/model/slot";
import { executeAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { EditorShownProvider, EditorTabIdProvider } from "@/workbench/contributions";
import { AgentsView } from "./AgentsView";
import { HomeEditor } from "./HomeEditor";
import { SessionEditor } from "./SessionEditor";
import {
  AGENT_TOOL_WINDOW_ZOOM_KEY,
  agentToolWindowFontActions,
  clearAgentTabFontZoom,
  clearAgentTaskFontZoom,
  resetAllAgentFontZoom,
  stepAgentSurfaceFontZoom,
  useAgentFontZoom,
} from "./fontZoom";
import { SESSION_KIND, sessionKey } from "./model";
import { disconnect, useAgents } from "./store";
import agentStyles from "./Agents.module.css";
import styles from "./Session.module.css";

let activeSlot: Partial<EditorSlot> | null = null;
const imageReads = new Map<string, string>();

vi.mock("@/editor/core/controller", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  editorController: () => ({
    get activeSlot() {
      return activeSlot;
    },
  }),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => {}),
  }),
}));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    fsProbe: async () => ({
      status: "ok",
      data: { size: 1, binary: false, tooLarge: false },
    }),
    fsReadImage: async (path: string) => {
      const url = imageReads.get(path);
      if (url) return { status: "ok", data: url };
      return { status: "error", error: { kind: "notFound", message: path } };
    },
    agentEntries: async () => ({ status: "ok", data: [] as AgentEntry[] }),
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentGroupedChanges: async () => ({
      status: "ok",
      data: { uncommitted: [], commits: [] },
    }),
    agentProviders: async () => ({ status: "ok", data: [] }),
    vcsBranchInfo: async () => ({ status: "ok", data: { head: "main" } }),
    vcsBranches: async () => ({ status: "ok", data: [] }),
  },
}));

const { registerEditorActions } = await import("@/editor/core/actions");
const { useTabs } = await import("@/editor/core/controller");

const makeTask = (id: string): AgentTask => ({
  id,
  title: id,
  provider: "copilot",
  status: "ready",
  isolation: "local",
  model: null,
  cwd: "/project",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [],
  usage: null,
  queue: [],
});

describe("Agent chat font size zoom", () => {
  const disposers: Array<() => void> = [];
  const views: EditorView[] = [];

  beforeEach(() => {
    resetAllEditorsFontZoom();
    resetAllAgentFontZoom();
    imageReads.clear();
    disposers.push(registerEditorActions());
    useContextKeys.setState({
      projectOpen: true,
      textEditorActive: false,
      editorFocus: true,
      popupOpen: false,
    });
    useProject.setState({
      project: {
        name: "openidea",
        root: "/project",
        isGit: true,
        workspace: null,
      } as never,
      settings: null,
    });
    const t1 = makeTask("t1");
    const t2 = makeTask("t2");
    useAgents.setState({
      loaded: true,
      tasks: new Map([
        [t1.id, t1],
        [t2.id, t2],
      ]),
      entries: new Map([
        [t1.id, [{ type: "agent", text: "Hello `world`" }]],
        [t2.id, [{ type: "agent", text: "Second task" }]],
      ]),
    });
  });

  afterEach(() => {
    cleanup();
    for (const view of views.splice(0)) view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    activeSlot = null;
    disconnect();
    resetAllAgentFontZoom();
    useProject.setState({ project: null, settings: null });
    useContextKeys.setState({}, true);
  });

  it("scales only the focused Agent chat tab with ⌘=/⌘-/⌘0, clamped to -6..36, leaving other chat tabs untouched", async () => {
    const { container } = render(
      <div>
        <div data-pane-id="left">
          <div data-editor-focus="" tabIndex={-1}>
            <EditorTabIdProvider value="tab-1">
              <EditorShownProvider value={true}>
                <SessionEditor
                  input={{
                    kind: SESSION_KIND,
                    key: sessionKey("t1"),
                    data: { task: "t1" },
                  }}
                />
              </EditorShownProvider>
            </EditorTabIdProvider>
          </div>
          <EditorTabIdProvider value="tab-kept">
            <EditorShownProvider value={false}>
              <SessionEditor
                input={{
                  kind: SESSION_KIND,
                  key: sessionKey("t2"),
                  data: { task: "t2" },
                }}
              />
            </EditorShownProvider>
          </EditorTabIdProvider>
        </div>
        <div data-pane-id="right">
          <div data-editor-focus="" tabIndex={-1}>
            <EditorTabIdProvider value="tab-2">
              <EditorShownProvider value={true}>
                <SessionEditor
                  input={{
                    kind: SESSION_KIND,
                    key: sessionKey("t1"),
                    data: { task: "t1" },
                  }}
                />
              </EditorShownProvider>
            </EditorTabIdProvider>
          </div>
        </div>
        <HomeEditor docked />
      </div>,
    );
    act(() => useTabs.setState((s) => ({ ...s, activePane: "left" })));

    const sessions = container.querySelectorAll<HTMLElement>(`.${styles.session}`);
    const leftSession = sessions[0]!;
    const keptSession = sessions[1]!;
    const rightSession = sessions[2]!;
    const home = container.querySelector<HTMLElement>('[class*="home"]')!;

    expect(leftSession.style.getPropertyValue("--agent-font-zoom")).toBe("0px");
    expect(rightSession.style.getPropertyValue("--agent-font-zoom")).toBe("0px");
    expect(home.style.getPropertyValue("--agent-font-zoom")).toBe("0px");

    // Works when the composer's CodeMirror input in tab-1 has focus — only tab-1 changes.
    leftSession.querySelector<HTMLElement>(".cm-content")!.focus();
    await act(() => executeAction("editor.increaseFontSize"));
    await act(() => executeAction("editor.increaseFontSize"));
    expect(leftSession.style.getPropertyValue("--agent-font-zoom")).toBe("2px");
    expect(leftSession.style.getPropertyValue("--markdown-zoom-scale")).toBe("1.1538");
    expect(keptSession.style.getPropertyValue("--agent-font-zoom")).toBe("0px");
    expect(rightSession.style.getPropertyValue("--agent-font-zoom")).toBe("0px");
    expect(home.style.getPropertyValue("--agent-font-zoom")).toBe("0px");

    // Focusing right split tab-2 (even showing the same task t1) zooms only tab-2.
    rightSession.querySelector<HTMLElement>(".cm-content")!.focus();
    await act(() => executeAction("editor.decreaseFontSize"));
    expect(rightSession.style.getPropertyValue("--agent-font-zoom")).toBe("-1px");
    expect(rightSession.style.getPropertyValue("--markdown-zoom-scale")).toBe("0.9231");
    expect(leftSession.style.getPropertyValue("--agent-font-zoom")).toBe("2px");

    // ⌘0 while focused in tab-2 resets only tab-2, keeping tab-1 at +2px.
    await act(() => executeAction("editor.resetFontSize"));
    expect(rightSession.style.getPropertyValue("--agent-font-zoom")).toBe("0px");
    expect(leftSession.style.getPropertyValue("--agent-font-zoom")).toBe("2px");

    // Works when the active pane's KindEditor [data-editor-focus] wrapper or body has focus.
    const leftWrapper = container.querySelector<HTMLElement>('[data-pane-id="left"] [data-editor-focus]')!;
    leftWrapper.focus();
    await act(() => executeAction("editor.increaseFontSize"));
    expect(leftSession.style.getPropertyValue("--agent-font-zoom")).toBe("3px");

    document.body.focus();
    await act(() => executeAction("editor.decreaseFontSize"));
    expect(leftSession.style.getPropertyValue("--agent-font-zoom")).toBe("2px");

    // Clamped to -6..36.
    act(() => stepAgentSurfaceFontZoom("tab:tab-1", 100));
    expect(useAgentFontZoom.getState().bySurface["tab:tab-1"]).toBe(36);
    await act(() => executeAction("editor.increaseFontSize"));
    expect(useAgentFontZoom.getState().bySurface["tab:tab-1"]).toBe(36);

    act(() => stepAgentSurfaceFontZoom("tab:tab-1", -100));
    expect(useAgentFontZoom.getState().bySurface["tab:tab-1"]).toBe(-6);
    await act(() => executeAction("editor.decreaseFontSize"));
    expect(useAgentFontZoom.getState().bySurface["tab:tab-1"]).toBe(-6);

    // ⌘0 on the active pane resets tab-1.
    await act(() => executeAction("editor.resetFontSize"));
    expect(leftSession.style.getPropertyValue("--agent-font-zoom")).toBe("0px");
    expect(leftSession.style.getPropertyValue("--markdown-zoom-scale")).toBe("1");
  });

  it("isolates docked Agent chat and code editor resets from each other", async () => {
    const ctx: EditorDocContext = {
      doc: 1,
      path: "/project/a.ts",
      language: "typescript",
      uiMode: null,
      readOnly: false,
    };
    const view = new EditorView({
      state: EditorState.create({
        doc: "const x = 1;",
        extensions: [cmFontZoom],
      }),
    });
    document.body.appendChild(view.dom);
    const handle = { view, ctx };
    _addEditor(handle);
    disposers.push(() => {
      _removeEditor(handle);
      view.dom.remove();
    });
    views.push(view);
    activeSlot = { view, disposed: false };

    const { container } = render(
      <SessionEditor
        docked
        input={{
          kind: SESSION_KIND,
          key: sessionKey("t1"),
          data: { task: "t1" },
        }}
      />,
    );
    const stream = container.querySelector<HTMLElement>(`.${styles.stream}`)!;

    // Zoom code editor first (+2), then zoom docked chat (+1).
    view.contentDOM.focus();
    await act(() => executeAction("editor.increaseFontSize"));
    await act(() => executeAction("editor.increaseFontSize"));
    expect(view.state.field(cmFontZoom)).toBe(2);

    stream.focus();
    await act(() => executeAction("editor.increaseFontSize"));
    expect(useAgentFontZoom.getState().bySurface["docked:agent:t1"]).toBe(1);
    expect(view.state.field(cmFontZoom)).toBe(2);

    // Resetting in code editor leaves docked chat at +1.
    view.contentDOM.focus();
    await act(() => executeAction("editor.resetFontSize"));
    expect(view.state.field(cmFontZoom)).toBe(0);
    expect(useAgentFontZoom.getState().bySurface["docked:agent:t1"]).toBe(1);

    // Zoom code editor again (+1); resetting in docked chat leaves code editor at +1.
    await act(() => executeAction("editor.increaseFontSize"));
    expect(view.state.field(cmFontZoom)).toBe(1);

    stream.focus();
    await act(() => executeAction("editor.resetFontSize"));
    expect(useAgentFontZoom.getState().bySurface["docked:agent:t1"]).toBeUndefined();
    expect(view.state.field(cmFontZoom)).toBe(1);
  });

  it("zooms with ⌘/Ctrl+wheel only on the hovered chat tab when editor.general.wheelZoom is enabled", () => {
    const { container } = render(
      <div>
        <EditorTabIdProvider value="tab-1">
          <SessionEditor
            input={{
              kind: SESSION_KIND,
              key: sessionKey("t1"),
              data: { task: "t1" },
            }}
          />
        </EditorTabIdProvider>
        <EditorTabIdProvider value="tab-2">
          <SessionEditor
            input={{
              kind: SESSION_KIND,
              key: sessionKey("t2"),
              data: { task: "t2" },
            }}
          />
        </EditorTabIdProvider>
      </div>,
    );
    const streams = container.querySelectorAll<HTMLElement>(`.${styles.stream}`);
    const stream1 = streams[0]!;

    const offEvent = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
      deltaY: -100,
    });
    act(() => {
      stream1.dispatchEvent(offEvent);
    });
    expect(offEvent.defaultPrevented).toBe(false);
    expect(useAgentFontZoom.getState().bySurface).toEqual({});

    act(() =>
      useProject.setState((s) => ({
        ...s,
        settings: { editor: { general: { wheelZoom: true } } } as never,
      })),
    );

    const up = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
      deltaY: -100,
    });
    act(() => {
      stream1.dispatchEvent(up);
    });
    expect(up.defaultPrevented).toBe(true);
    expect(useAgentFontZoom.getState().bySurface).toEqual({ "tab:tab-1": 1 });

    const down = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: 100,
    });
    act(() => {
      stream1.dispatchEvent(down);
    });
    expect(down.defaultPrevented).toBe(true);
    expect(useAgentFontZoom.getState().bySurface).toEqual({});

    const plain = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: -100,
    });
    act(() => {
      stream1.dispatchEvent(plain);
    });
    expect(plain.defaultPrevented).toBe(false);
  });

  it("sizes SVG and raster images in replies so they scale with --markdown-zoom-scale", async () => {
    const svgUrl = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120"></svg>')}`;
    const pngUrl = "data:image/png;base64,iVBORw0KGgo=";
    imageReads.set("/project/diagram.svg", svgUrl);
    imageReads.set("/project/shot.png", pngUrl);

    act(() =>
      useAgents.setState((s) => ({
        ...s,
        entries: new Map([
          [
            "t1",
            [
              {
                type: "agent",
                text: "![Diagram](diagram.svg)\n\n![Shot](shot.png)",
              },
            ],
          ],
        ]),
      })),
    );

    const { container } = render(
      <EditorShownProvider value={true}>
        <SessionEditor
          input={{
            kind: SESSION_KIND,
            key: sessionKey("t1"),
            data: { task: "t1" },
          }}
        />
      </EditorShownProvider>,
    );

    await vi.waitFor(() => {
      const diag = container.querySelector<HTMLImageElement>('img[alt="Diagram"]');
      expect(diag?.getAttribute("src")).toBe(svgUrl);
    });

    const diag = container.querySelector<HTMLImageElement>('img[alt="Diagram"]')!;
    expect(diag.hasAttribute("data-natural-width")).toBe(true);
    expect(diag.style.getPropertyValue("--image-width")).toBe("320px");

    const shot = container.querySelector<HTMLImageElement>('img[alt="Shot"]')!;
    Object.defineProperty(shot, "naturalWidth", {
      value: 640,
      configurable: true,
    });
    Object.defineProperty(shot, "naturalHeight", {
      value: 360,
      configurable: true,
    });
    act(() => {
      shot.dispatchEvent(new Event("load"));
    });
    expect(shot.hasAttribute("data-natural-width")).toBe(true);
    expect(shot.style.getPropertyValue("--image-width")).toBe("640px");
  });

  it("applies the Agents › Chat font choices as surface variables, with zoom on top of the chosen size", () => {
    const { container } = render(
      <EditorShownProvider value={true}>
        <SessionEditor
          input={{
            kind: SESSION_KIND,
            key: sessionKey("t1"),
            data: { task: "t1" },
          }}
        />
      </EditorShownProvider>,
    );
    const session = container.querySelector<HTMLElement>(`.${styles.session}`)!;
    // Defaults follow the interface and built-in code fonts: no surface overrides.
    expect(session.style.getPropertyValue("--agent-font-ui")).toBe("");
    expect(session.style.getPropertyValue("--agent-font-code")).toBe("");
    expect(session.style.getPropertyValue("--agent-fs-code-chosen")).toBe("");
    expect(session.style.getPropertyValue("--fs-ui")).toBe("");
    expect(session.style.getPropertyValue("--fs-code")).toBe("");
    expect(session.hasAttribute("data-agent-custom-chat")).toBe(false);
    expect(session.style.getPropertyValue("--agent-ui-fs")).toBe("");

    act(() =>
      useProject.setState((s) => ({
        ...s,
        settings: {
          agents: {
            chatUseUiFont: false,
            chatFontFamily: "Maple Mono NF CN",
            chatFontFallback: "PingFang SC",
            chatFontSize: 16,
            codeUseDefaultFont: false,
            codeFontFamily: "Hack",
            codeFontSize: 15,
          },
        } as never,
      })),
    );
    expect(session.style.getPropertyValue("--agent-font-ui")).toContain('"Maple Mono NF CN"');
    expect(session.style.getPropertyValue("--agent-font-ui")).toContain('"PingFang SC"');
    expect(session.style.getPropertyValue("--agent-fs-ui")).toBe("calc(16px + var(--agent-font-zoom, 0px))");
    expect(session.style.getPropertyValue("--agent-fs-small")).toBe("calc(15px + var(--agent-font-zoom, 0px))");
    expect(session.style.getPropertyValue("--agent-font-code")).toContain('"Hack"');
    expect(session.style.getPropertyValue("--agent-fs-code")).toBe("calc(15px + var(--agent-font-zoom, 0px))");
    expect(session.style.getPropertyValue("--agent-fs-code-chosen")).toBe("var(--agent-fs-code)");
    expect(session.style.getPropertyValue("--lh-code")).toBe("25px");
    // The surface's own interface and code tokens follow the dedicated Agent sizes, not
    // the global Appearance/Editor font sizes.
    expect(session.style.getPropertyValue("--fs-ui")).toBe("16px");
    expect(session.style.getPropertyValue("--fs-small")).toBe("15px");
    expect(session.style.getPropertyValue("--fs-tiny")).toBe("14px");
    expect(session.style.getPropertyValue("--fs-code")).toBe("15px");
    // Fixed composer chrome keeps the global interface scale to match portaled popups.
    expect(session.hasAttribute("data-agent-custom-chat")).toBe(true);
    expect(session.style.getPropertyValue("--agent-ui-fs")).toBe("13px");
    expect(session.style.getPropertyValue("--agent-ui-fs-small")).toBe("12px");
    expect(session.style.getPropertyValue("--agent-ui-fs-tiny")).toBe("11px");

    // Keyboard zoom steps on top of the chosen chat size, not the interface size.
    act(() => stepAgentSurfaceFontZoom("agent:t1", 2));
    expect(session.style.getPropertyValue("--markdown-zoom-scale")).toBe("1.125");
  });

  it("shows the Agent font size indicator using the dedicated chat size, and resets or closes it", async () => {
    act(() =>
      useProject.setState((s) => ({
        ...s,
        settings: {
          appearance: { useCustomFont: true, uiFontSize: 18 },
          editor: { fontSize: 30, general: { wheelZoom: true } },
          agents: {
            chatUseUiFont: false,
            chatFontSize: 16,
            chatFontFamily: "Maple Mono NF CN",
            chatFontFallback: "",
            codeUseDefaultFont: false,
            codeFontSize: 20,
            codeFontFamily: "Hack",
            codeFontFallback: "",
          },
        } as never,
      })),
    );
    const { container } = render(
      <SessionEditor
        docked
        input={{
          kind: SESSION_KIND,
          key: sessionKey("t1"),
          data: { task: "t1" },
        }}
      />,
    );
    const session = container.querySelector<HTMLElement>(`.${styles.session}`)!;
    const stream = container.querySelector<HTMLElement>(`.${styles.stream}`)!;

    expect(within(session).queryByRole("group", { name: "Agent font size" })).toBeNull();
    expect(session.style.getPropertyValue("--fs-ui")).toBe("16px");
    expect(session.style.getPropertyValue("--fs-small")).toBe("15px");
    expect(session.style.getPropertyValue("--fs-code")).toBe("20px");
    expect(session.style.getPropertyValue("--agent-ui-fs")).toBe("18px");
    expect(session.style.getPropertyValue("--agent-ui-fs-small")).toBe("17px");

    // Changing the main interface size leaves the dedicated Agent tokens alone, while fixed
    // composer chrome follows the global interface size to match portaled popups.
    act(() =>
      useProject.setState((s) => ({
        ...s,
        settings: { ...(s.settings as object), appearance: { useCustomFont: true, uiFontSize: 11 } } as never,
      })),
    );
    expect(session.style.getPropertyValue("--fs-ui")).toBe("16px");
    expect(session.style.getPropertyValue("--fs-code")).toBe("20px");
    expect(session.style.getPropertyValue("--agent-ui-fs")).toBe("11px");
    expect(session.style.getPropertyValue("--agent-ui-fs-small")).toBe("10px");
    expect(session.style.getPropertyValue("--agent-ui-fs-tiny")).toBe("9px");

    stream.focus();
    fireEvent.wheel(stream, { ctrlKey: true, deltaY: -100 });
    expect(session.style.getPropertyValue("--agent-font-zoom")).toBe("1px");
    const indicator = within(session).getByRole("group", { name: "Agent font size" });
    expect(within(indicator).getByRole("status")).toHaveTextContent("Font size: 17 px");
    expect(within(indicator).getByRole("button", { name: "Open Agent Settings" })).toBeTruthy();

    // Clicking the gear button jumps straight to the Font section on Agents › General (`agents.chat#font`).
    const settingsOpened: unknown[] = [];
    const { registerActions } = await import("@/platform/actions");
    const unregisterSettings = registerActions([
      { id: "file.settings", title: "Settings", run: ({ arg }) => void settingsOpened.push(arg) },
    ]);
    try {
      fireEvent.click(within(indicator).getByRole("button", { name: "Open Agent Settings" }));
      await waitFor(() => expect(settingsOpened).toEqual(["agents.chat#font"]));
      expect(within(session).queryByRole("group", { name: "Agent font size" })).toBeNull();
    } finally {
      unregisterSettings();
    }

    fireEvent.wheel(stream, { ctrlKey: true, deltaY: -100 });
    const zoomedIndicator = within(session).getByRole("group", { name: "Agent font size" });
    expect(within(zoomedIndicator).getByRole("status")).toHaveTextContent("Font size: 18 px");

    fireEvent.click(within(zoomedIndicator).getByRole("button", { name: "Reset Font Size" }));
    expect(useAgentFontZoom.getState().bySurface["docked:agent:t1"]).toBeUndefined();
    expect(session.style.getPropertyValue("--agent-font-zoom")).toBe("0px");
    expect(within(session).queryByRole("group", { name: "Agent font size" })).toBeNull();
    expect(stream).toHaveFocus();

    // Escape closes the indicator without resetting the zoom and returns focus to the chat.
    fireEvent.wheel(stream, { ctrlKey: true, deltaY: -100 });
    const again = within(session).getByRole("group", { name: "Agent font size" });
    const resetButton = within(again).getByRole("button", { name: "Reset Font Size" });
    resetButton.focus();
    fireEvent.keyDown(resetButton, { key: "Escape" });
    expect(within(session).queryByRole("group", { name: "Agent font size" })).toBeNull();
    expect(useAgentFontZoom.getState().bySurface["docked:agent:t1"]).toBe(1);
    expect(stream).toHaveFocus();
  });

  it("uses the interface size as the indicator base when the Agent chat follows the interface font", () => {
    act(() =>
      useProject.setState((s) => ({
        ...s,
        settings: {
          appearance: { useCustomFont: true, uiFontSize: 18 },
          editor: { general: { wheelZoom: true } },
        } as never,
      })),
    );
    const { container } = render(
      <SessionEditor
        docked
        input={{
          kind: SESSION_KIND,
          key: sessionKey("t1"),
          data: { task: "t1" },
        }}
      />,
    );
    const session = container.querySelector<HTMLElement>(`.${styles.session}`)!;
    const stream = container.querySelector<HTMLElement>(`.${styles.stream}`)!;
    expect(session.style.getPropertyValue("--fs-ui")).toBe("");

    fireEvent.wheel(stream, { ctrlKey: true, deltaY: -100 });
    const indicator = within(session).getByRole("group", { name: "Agent font size" });
    expect(within(indicator).getByRole("status")).toHaveTextContent("Font size: 19 px");
  });

  it("shows the Agent font size indicator only on the most recently zoomed chat surface", () => {
    act(() =>
      useProject.setState((s) => ({
        ...s,
        settings: { editor: { general: { wheelZoom: true } } } as never,
      })),
    );
    const { container } = render(
      <div>
        <EditorTabIdProvider value="tab-1">
          <SessionEditor
            input={{
              kind: SESSION_KIND,
              key: sessionKey("t1"),
              data: { task: "t1" },
            }}
          />
        </EditorTabIdProvider>
        <EditorTabIdProvider value="tab-2">
          <SessionEditor
            input={{
              kind: SESSION_KIND,
              key: sessionKey("t2"),
              data: { task: "t2" },
            }}
          />
        </EditorTabIdProvider>
      </div>,
    );
    const sessions = container.querySelectorAll<HTMLElement>(`.${styles.session}`);
    const session1 = sessions[0]!;
    const session2 = sessions[1]!;
    const stream1 = session1.querySelector<HTMLElement>(`.${styles.stream}`)!;
    const stream2 = session2.querySelector<HTMLElement>(`.${styles.stream}`)!;

    fireEvent.wheel(stream1, { ctrlKey: true, deltaY: -100 });
    expect(within(session1).getByRole("group", { name: "Agent font size" })).toBeTruthy();
    expect(within(session2).queryByRole("group", { name: "Agent font size" })).toBeNull();

    fireEvent.wheel(stream2, { ctrlKey: true, deltaY: -100 });
    expect(within(session1).queryByRole("group", { name: "Agent font size" })).toBeNull();
    expect(within(session2).getByRole("group", { name: "Agent font size" })).toBeTruthy();
  });

  it("prunes bySurface entries when a tab closes or a task is removed", () => {
    stepAgentSurfaceFontZoom("tab:tab-a", 4);
    stepAgentSurfaceFontZoom("tab:tab-b", -2);
    stepAgentSurfaceFontZoom("docked:agent:t1", 3);
    stepAgentSurfaceFontZoom("agent:t1", 2);
    expect(useAgentFontZoom.getState().bySurface).toEqual({
      "tab:tab-a": 4,
      "tab:tab-b": -2,
      "docked:agent:t1": 3,
      "agent:t1": 2,
    });

    clearAgentTabFontZoom("tab-a");
    expect(useAgentFontZoom.getState().bySurface).toEqual({
      "tab:tab-b": -2,
      "docked:agent:t1": 3,
      "agent:t1": 2,
    });

    clearAgentTaskFontZoom("agent:t1");
    expect(useAgentFontZoom.getState().bySurface).toEqual({
      "tab:tab-b": -2,
    });
  });

  it("zooms the Agents tool window independently with keyboard/wheel actions, shows its indicator, and links to agents.chat#toolWindowFont", async () => {
    const { registerActions } = await import("@/platform/actions");
    const { installKeyboardDispatcher, useKeymap } = await import("@/platform/keymap");
    const unregisterToolWindowActions = registerActions(agentToolWindowFontActions());
    const uninstallKeys = installKeyboardDispatcher(window);
    useKeymap.setState({ preset: "intellij-macos", overrides: {} });
    act(() =>
      useProject.setState((s) => ({
        ...s,
        settings: {
          appearance: { useCustomFont: true, uiFontSize: 13 },
          editor: { general: { wheelZoom: true } },
          agents: { toolWindowUseUiFont: false, toolWindowFontSize: 15 },
        } as never,
      })),
    );
    try {
      const { container } = render(
        <div>
          <AgentsView />
          <EditorTabIdProvider value="tab-chat">
            <SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("t1"), data: { task: "t1" } }} />
          </EditorTabIdProvider>
        </div>,
      );
      const tasksEl = container.querySelector<HTMLElement>(`.${agentStyles.tasks}`)!;
      const tree = within(tasksEl).getByRole("tree", { name: "Agent tasks" });
      const session = container.querySelector<HTMLElement>(`.${styles.session}`)!;

      // Configured tool window font size applies immediately without affecting chat tabs.
      expect(tasksEl.style.getPropertyValue("--fs-ui")).toBe("15px");
      expect(tasksEl.style.getPropertyValue("--fs-small")).toBe("14px");
      expect(tasksEl.style.getPropertyValue("--fs-tiny")).toBe("13px");
      expect(session.style.getPropertyValue("--agent-font-zoom")).toBe("0px");

      // Focus the Agents task tree -> agentTaskListFocus becomes true, and ⌘= / ⌘- zoom only it.
      act(() => tree.focus());
      expect(useContextKeys.getState().agentTaskListFocus).toBe(true);

      await act(async () => {
        fireEvent.keyDown(tree, { key: "=", code: "Equal", metaKey: true });
      });
      await act(() => executeAction("agents.toolWindow.increaseFontSize"));
      expect(useAgentFontZoom.getState().bySurface[AGENT_TOOL_WINDOW_ZOOM_KEY]).toBe(2);
      expect(tasksEl.style.getPropertyValue("--fs-ui")).toBe("17px");
      expect(tasksEl.style.getPropertyValue("--fs-small")).toBe("16px");
      expect(session.style.getPropertyValue("--agent-font-zoom")).toBe("0px");

      const indicator = within(tasksEl).getByRole("group", { name: "Agents tool window font size" });
      expect(within(indicator).getByRole("status")).toHaveTextContent("Font size: 17 px");

      // Gear button opens Settings › Agents › General scrolled directly to Tool Window Font (`agents.chat#toolWindowFont`).
      const settingsOpened: unknown[] = [];
      const unregisterSettings = registerActions([
        { id: "file.settings", title: "Settings", run: ({ arg }) => void settingsOpened.push(arg) },
      ]);
      try {
        fireEvent.click(within(indicator).getByRole("button", { name: "Open Agent Settings" }));
        await waitFor(() => expect(settingsOpened).toEqual(["agents.chat#toolWindowFont"]));
        expect(within(tasksEl).queryByRole("group", { name: "Agents tool window font size" })).toBeNull();
      } finally {
        unregisterSettings();
      }

      // ⌘- decreases font size and Reset Font Size restores the configured 15px base.
      await act(async () => {
        fireEvent.keyDown(tree, { key: "-", code: "Minus", metaKey: true });
      });
      expect(tasksEl.style.getPropertyValue("--fs-ui")).toBe("16px");
      const resetBtn = within(within(tasksEl).getByRole("group", { name: "Agents tool window font size" })).getByRole(
        "button",
        { name: "Reset Font Size" },
      );
      fireEvent.click(resetBtn);
      expect(useAgentFontZoom.getState().bySurface[AGENT_TOOL_WINDOW_ZOOM_KEY]).toBeUndefined();
      expect(tasksEl.style.getPropertyValue("--fs-ui")).toBe("15px");
      expect(within(tasksEl).queryByRole("group", { name: "Agents tool window font size" })).toBeNull();
    } finally {
      uninstallKeys();
      unregisterToolWindowActions();
    }
  });
});
