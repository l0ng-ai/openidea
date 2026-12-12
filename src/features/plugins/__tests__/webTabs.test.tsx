import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { PluginInfo, ViewEvent } from "@/bindings";
import {
  provideEditorService,
  ToolWindowShownProvider,
  useContributions,
  useEditorTabTitles,
  type EditorInput,
  type EditorService,
} from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { clearUiContributions, syncUiContributions } from "../projection";
import { handleRuntimeEvent } from "../runtimeUi";
import { usePlugins } from "../store";
import { defineViewUiPoints, startViewUi } from "../uiPoints";
import { FRAME_TAG } from "../views/frame";
import {
  PLUGIN_WEB_TAB_EDITOR_KIND,
  clearPendingWebTabMessages,
  clearWebTabs,
  deliverWebTabMessage,
  useWebTabs,
  webTabInputKey,
} from "../views/webTab";
import {
  PluginWebTabEditor,
  PluginWebTabTrailing,
  canNavigatePluginWebTab,
  onClosePluginWebTab,
  pluginWebTabIcon,
  pluginWebTabTitle,
} from "../views/webTabEditor";

function makePlugin(id = "dengliu.slack", overrides: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id,
    name: "Slack",
    version: "0.1.0",
    description: "",
    descriptionLocales: {},
    authors: [],
    homepage: null,
    changeNotes: null,
    changeNotesLocales: {},
    icon: null,
    javaAgent: null,
    source: "installed",
    path: "/plugins/slack",
    enabled: true,
    status: "active",
    error: null,
    hasCode: true,
    capabilities: [],
    netHosts: [],
    netSettings: [],
    contributions: [],
    activation: [],
    warnings: [],
    stats: {
      activations: 1,
      activationMs: 1,
      calls: 0,
      errors: 0,
      maxCallMs: 0,
      p95CallMs: 0,
      slowCalls: 0,
      crashes: 0,
      reclaims: 0,
    },
    publisher: null,
    previousVersion: null,
    depends: [],
    dependents: [],
    extensionPoints: [],
    ...overrides,
  };
}

let cleanupPoints: (() => void) | null = null;
let cleanupEditorKind: (() => void) | null = null;

afterEach(() => {
  cleanupPoints?.();
  cleanupPoints = null;
  cleanupEditorKind?.();
  cleanupEditorKind = null;
  clearUiContributions();
  clearWebTabs();
  clearPendingWebTabMessages();
  setPluginsBackend(null);
  usePlugins.setState({ plugins: [], ui: [] });
});

function setupWebTabPlugin(declOverrides: Record<string, unknown> = {}, assets: [string, string][] = []) {
  const plugin = makePlugin();
  const events: { pluginId: string; view: string; event: ViewEvent }[] = [];
  const base = createMemoryPluginsBackend();
  const backend = {
    ...base,
    webPageUrl: vi.fn(
      async (pluginId: string, view: string) => `openidea-plugin://localhost/${pluginId}/v1/web/${view}.html`,
    ),
    viewEvent: vi.fn(async (pluginId: string, view: string, event: ViewEvent) => {
      events.push({ pluginId, view, event });
    }),
    assets: vi.fn(async () => assets),
  };
  setPluginsBackend(backend);

  const openInput = vi.fn(async () => {});
  const closeInput = vi.fn(async () => true);
  provideEditorService({
    openFile: vi.fn(async () => {}),
    openInput,
    closeInput,
    activePath: () => null,
    activeCursor: () => null,
    saveAll: vi.fn(async () => {}),
  } satisfies EditorService);

  cleanupPoints = defineViewUiPoints();
  cleanupEditorKind = startViewUi(() => {});

  const ui = [
    {
      pluginId: plugin.id,
      point: "webTabs",
      key: "conversation",
      label: "Conversation",
      decl: {
        id: "conversation",
        title: "Conversation",
        icon: "review-comment",
        web: "web/chat.html",
        keepAlive: true,
        restorable: true,
        ...declOverrides,
      },
    },
  ];
  usePlugins.setState({ plugins: [plugin], ui });
  syncUiContributions(ui, [plugin]);
  return { plugin, backend, events, openInput, closeInput };
}

describe("plugin webTabs (API 1.23)", () => {
  it("opens, splits, updates, badges, and closes keyed web tabs via runtime events", () => {
    const { plugin, openInput, closeInput } = setupWebTabPlugin();

    const handledOpen = handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "conversation",
        key: "ch:C123",
        title: "#backend-alerts",
        icon: "bell",
        params: JSON.stringify({ kind: "channel", id: "C123" }),
        badge: "accent",
        badgeTooltip: "2 mentions",
        focus: true,
        placement: "active",
      },
    });
    expect(handledOpen).toBe(true);
    const key = webTabInputKey(plugin.id, "conversation", "ch:C123");
    expect(openInput).toHaveBeenCalledWith(
      {
        kind: PLUGIN_WEB_TAB_EDITOR_KIND,
        key,
        data: {
          pluginId: plugin.id,
          tabId: "conversation",
          key: "ch:C123",
          title: "#backend-alerts",
          icon: "bell",
          params: JSON.stringify({ kind: "channel", id: "C123" }),
          badge: "accent",
          badgeTooltip: "2 mentions",
        },
      },
      { focus: true, edge: undefined },
    );

    // Split placement + preview focus=false (e.g. opening a thread beside a channel).
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "conversation",
        key: "th:C123:1700.1",
        title: "Thread: NPE",
        icon: null,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: false,
        placement: "splitRight",
      },
    });
    expect(openInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: webTabInputKey(plugin.id, "conversation", "th:C123:1700.1") }),
      { focus: false, edge: "right" },
    );

    // Forced splitLeft & splitBottom map to edge splits (no singleton/beside override).
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "conversation",
        key: "ch:left",
        title: "#left",
        icon: null,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: true,
        placement: "splitLeft",
      },
    });
    expect(openInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: webTabInputKey(plugin.id, "conversation", "ch:left") }),
      { focus: true, edge: "left" },
    );

    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "conversation",
        key: "ch:bottom",
        title: "#bottom",
        icon: null,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: true,
        placement: "splitBottom",
      },
    });
    expect(openInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: webTabInputKey(plugin.id, "conversation", "ch:bottom") }),
      { focus: true, edge: "bottom" },
    );

    // Opt-in beside* placements reuse adjacent groups and enable singleton relocation + data refresh.
    for (const [placement, beside] of [
      ["besideLeft", "left"],
      ["besideRight", "right"],
      ["besideBottom", "bottom"],
    ] as const) {
      handleRuntimeEvent({
        type: "openWebTab",
        pluginId: plugin.id,
        tab: {
          tabId: "conversation",
          key: `th:${placement}`,
          title: placement,
          icon: null,
          params: null,
          badge: null,
          badgeTooltip: null,
          focus: false,
          placement,
        },
      });
      expect(openInput).toHaveBeenLastCalledWith(
        expect.objectContaining({ key: webTabInputKey(plugin.id, "conversation", `th:${placement}`) }),
        { focus: false, beside, singleton: true, refreshData: true },
      );
    }

    // Title, icon, and trailing badge updates bump editor tab title revision.
    const input: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key,
      data: { pluginId: plugin.id, tabId: "conversation", key: "ch:C123", title: "#backend-alerts" },
    };
    expect(pluginWebTabTitle(input)).toBe("#backend-alerts");
    expect(pluginWebTabIcon(input)).toBe("bell");

    const { rerender } = render(<PluginWebTabTrailing input={input} />);
    expect(screen.getByRole("status", { name: "2 mentions" })).toBeInTheDocument();

    const revBefore = useEditorTabTitles.getState().revision;
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:C123",
        patch: {
          title: "#backend-alerts (read)",
          icon: "",
          params: null,
          badge: "none",
          badgeTooltip: "",
        },
      });
    });
    expect(useEditorTabTitles.getState().revision).toBeGreaterThan(revBefore);
    expect(pluginWebTabTitle(input)).toBe("#backend-alerts (read)");
    // Clearing icon override falls back to the declared template icon.
    expect(pluginWebTabIcon(input)).toBe("review-comment");
    rerender(<PluginWebTabTrailing input={input} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Close event calls EditorService.closeInput with the exact tab key.
    handleRuntimeEvent({
      type: "closeWebTab",
      pluginId: plugin.id,
      tabId: "conversation",
      key: "ch:C123",
    });
    expect(closeInput).toHaveBeenCalledWith(key);
  });

  it("loads SVG declaration icons (light/dark) and updates tab icon", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>`;
    const { plugin } = setupWebTabPlugin({ icon: "icons/slack.svg", iconDark: "icons/slack_dark.svg" }, [
      ["webTabIcon/conversation/light", svg],
      ["webTabIcon/conversation/dark", svg],
    ]);
    const key = webTabInputKey(plugin.id, "conversation", "dm:D1");
    const input: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key,
      data: { pluginId: plugin.id, tabId: "conversation", key: "dm:D1", title: "@alex" },
    };
    await waitFor(() => {
      expect(pluginWebTabIcon(input)).toBe(`ext:${plugin.id}/webTab-conversation`);
    });
  });

  it("isolates per-tab messages, buffers early delivery, reports visibility and close, and handles tab.get/close", async () => {
    const { plugin, events, closeInput } = setupWebTabPlugin();
    const keyA = webTabInputKey(plugin.id, "conversation", "ch:A");
    const keyB = webTabInputKey(plugin.id, "conversation", "ch:B");

    const inputA: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key: keyA,
      data: {
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:A",
        title: "#alpha",
        params: JSON.stringify({ id: "A" }),
      },
    };
    const inputB: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key: keyB,
      data: {
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:B",
        title: "#beta",
        params: JSON.stringify({ id: "B" }),
      },
    };

    // Buffer a message before Tab A mounts — should be delivered ONLY to Tab A upon load.
    deliverWebTabMessage(plugin.id, "conversation", "ch:A", "buffered-for-A");

    const { rerender } = render(
      <>
        <ToolWindowShownProvider value={true}>
          <PluginWebTabEditor input={inputA} />
        </ToolWindowShownProvider>
        <ToolWindowShownProvider value={false}>
          <PluginWebTabEditor input={inputB} />
        </ToolWindowShownProvider>
      </>,
    );

    const frames = await screen.findAllByTitle(/#(alpha|beta)/);
    expect(frames).toHaveLength(2);
    const frameA = screen.getByTitle("#alpha") as HTMLIFrameElement;
    const frameB = screen.getByTitle("#beta") as HTMLIFrameElement;
    expect(frameA.getAttribute("src")).toContain("?openidea=web-tab");
    expect(frameB.getAttribute("src")).toContain("?openidea=web-tab");

    const postedA: unknown[] = [];
    const postedB: unknown[] = [];
    const winA = { postMessage: vi.fn((m: unknown) => postedA.push(m)) } as unknown as Window;
    const winB = { postMessage: vi.fn((m: unknown) => postedB.push(m)) } as unknown as Window;
    Object.defineProperty(frameA, "contentWindow", { value: winA, configurable: true });
    Object.defineProperty(frameB, "contentWindow", { value: winB, configurable: true });

    // Trigger load so buffered message flushes to A only.
    act(() => {
      frameA.dispatchEvent(new Event("load"));
      frameB.dispatchEvent(new Event("load"));
    });
    expect(postedA).toContainEqual(expect.objectContaining({ tag: FRAME_TAG, text: "buffered-for-A" }));
    expect(postedB).not.toContainEqual(expect.objectContaining({ text: "buffered-for-A" }));

    // Live message to B goes only to B.
    act(() => {
      handleRuntimeEvent({
        type: "webTabMessage",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:B",
        message: "hello-B",
      });
    });
    expect(postedB).toContainEqual(expect.objectContaining({ tag: FRAME_TAG, text: "hello-B" }));
    expect(postedA).not.toContainEqual(expect.objectContaining({ text: "hello-B" }));

    // Visibility events reported for both tabs on initial render.
    expect(events).toContainEqual({
      pluginId: plugin.id,
      view: "conversation",
      event: { kind: "tabVisibility", key: "ch:A", visible: true },
    });
    expect(events).toContainEqual({
      pluginId: plugin.id,
      view: "conversation",
      event: { kind: "tabVisibility", key: "ch:B", visible: false },
    });

    // Inbound text from Frame A routes as ViewEvent::TabMessage with key "ch:A".
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: winA,
          data: { tag: FRAME_TAG, text: '{"op":"send","body":"hi"}' },
        }),
      );
    });
    expect(events).toContainEqual({
      pluginId: plugin.id,
      view: "conversation",
      event: { kind: "tabMessage", key: "ch:A", text: '{"op":"send","body":"hi"}' },
    });

    // `tab.get` returns exact snapshot for Frame A.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: winA,
          data: { tag: FRAME_TAG, call: 1, op: "tab.get", args: {} },
        }),
      );
    });
    await waitFor(() => {
      expect(postedA).toContainEqual(
        expect.objectContaining({
          tag: FRAME_TAG,
          reply: 1,
          value: {
            tabId: "conversation",
            key: "ch:A",
            title: "#alpha",
            params: JSON.stringify({ id: "A" }),
            visible: true,
          },
        }),
      );
    });

    // `tab.close` closes Tab A through EditorService.closeInput.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: winA,
          data: { tag: FRAME_TAG, call: 2, op: "tab.close", args: {} },
        }),
      );
    });
    await waitFor(() => expect(closeInput).toHaveBeenCalledWith(keyA));

    // Hiding Tab A sends tabVisibility(false) AND notifies iframe via `{ webTab: ... }`.
    rerender(
      <>
        <ToolWindowShownProvider value={false}>
          <PluginWebTabEditor input={inputA} />
        </ToolWindowShownProvider>
        <ToolWindowShownProvider value={true}>
          <PluginWebTabEditor input={inputB} />
        </ToolWindowShownProvider>
      </>,
    );
    expect(events).toContainEqual({
      pluginId: plugin.id,
      view: "conversation",
      event: { kind: "tabVisibility", key: "ch:A", visible: false },
    });
    expect(events).toContainEqual({
      pluginId: plugin.id,
      view: "conversation",
      event: { kind: "tabVisibility", key: "ch:B", visible: true },
    });
    expect(postedA).toContainEqual(
      expect.objectContaining({ tag: FRAME_TAG, webTab: expect.objectContaining({ key: "ch:A", visible: false }) }),
    );

    // Closing notifies plugin and removes live state.
    onClosePluginWebTab(inputA);
    expect(events).toContainEqual({
      pluginId: plugin.id,
      view: "conversation",
      event: { kind: "tabClosed", key: "ch:A" },
    });
    expect(useWebTabs.getState().tabs[keyA]).toBeUndefined();
  });

  it("honors keepAlive=false, restorable=false, and registers pluginWebTab EditorKind", async () => {
    const { plugin } = setupWebTabPlugin({ keepAlive: false, restorable: false });
    const kind = useContributions.getState().editorKinds.get(PLUGIN_WEB_TAB_EDITOR_KIND);
    expect(kind).toBeDefined();
    expect(kind?.keepAlive).toBe(true);
    expect(kind?.restorable).toBe(true);

    const key = webTabInputKey(plugin.id, "conversation", "ch:ephemeral");
    const input: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key,
      data: { pluginId: plugin.id, tabId: "conversation", key: "ch:ephemeral", title: "#ephemeral" },
    };

    // Not restorable when closed; navigable when already open.
    expect(canNavigatePluginWebTab(input, false)).toBe(false);
    expect(canNavigatePluginWebTab(input, true)).toBe(true);

    // When hidden and keepAlive=false, iframe unmounts.
    const { rerender } = render(
      <ToolWindowShownProvider value={false}>
        <PluginWebTabEditor input={input} />
      </ToolWindowShownProvider>,
    );
    expect(screen.queryByTitle("#ephemeral")).not.toBeInTheDocument();

    rerender(
      <ToolWindowShownProvider value={true}>
        <PluginWebTabEditor input={input} />
      </ToolWindowShownProvider>,
    );
    expect(await screen.findByTitle("#ephemeral")).toBeInTheDocument();
  });

  it("clearWebTabs scoped by tabId preserves sibling webTab declarations of the same plugin", () => {
    const { plugin } = setupWebTabPlugin();
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "conversation",
        key: "ch:1",
        title: "#one",
        icon: null,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: true,
        placement: "active",
      },
    });
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "thread",
        key: "th:1:2",
        title: "Thread",
        icon: null,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: true,
        placement: "active",
      },
    });
    clearWebTabs(plugin.id, "conversation");
    expect(useWebTabs.getState().tabs[webTabInputKey(plugin.id, "conversation", "ch:1")]).toBeUndefined();
    expect(useWebTabs.getState().tabs[webTabInputKey(plugin.id, "thread", "th:1:2")]).toBeDefined();
  });
});
