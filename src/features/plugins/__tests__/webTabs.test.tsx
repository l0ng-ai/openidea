import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PluginInfo, ViewEvent } from "@/bindings";
import { Tabs, type TabItem } from "@/ui";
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
  webTabSvgIconName,
} from "../views/webTab";
import {
  PluginWebTabEditor,
  PluginWebTabTrailing,
  canNavigatePluginWebTab,
  onClosePluginWebTab,
  pluginWebTabIcon,
  pluginWebTabTitle,
} from "../views/webTabEditor";

const VALID_1X1_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const BRAND_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="3" fill="#4A154B"/></svg>';
const ALT_BRAND_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#5E6AD2"/></svg>';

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
    fsReadSettings: [],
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
  it("binds native reviews to the real tab key and replaces only stale comparisons", async () => {
    const { plugin, backend } = setupWebTabPlugin({ review: true });
    let finishPreview!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishPreview = resolve;
    });
    const review = vi.spyOn(backend, "review").mockImplementation(async (_, view, __, req) => {
      if (req.kind === "open") return { kind: "mounted", value: view };
      if (req.kind === "render")
        return {
          kind: "model",
          value: {
            directory: true,
            toolbar: [],
            status: null,
            rows: [
              {
                item: {
                  key: "src",
                  label: "index.ts",
                  icon: null,
                  parent: null,
                  detail: null,
                  expanded: false,
                  expandable: false,
                },
                file: { name: "src/index.ts", comparisonKey: "a", status: "modified" },
              },
              {
                item: {
                  key: "test",
                  label: "index.test.ts",
                  icon: null,
                  parent: null,
                  detail: null,
                  expanded: false,
                  expandable: false,
                },
                file: { name: "test/index.test.ts", comparisonKey: "b", status: "added" },
              },
            ],
          },
        };
      if (req.kind === "preview") {
        if (view === "tab:conversation:1:ch:A" && req.value.comparisonKey === "b") await pending;
        return { kind: "message", value: "preview for " + view + "/" + req.value.comparisonKey };
      }
      return { kind: "done" };
    });
    const input = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key: webTabInputKey(plugin.id, "conversation", "ch:A"),
      data: { pluginId: plugin.id, tabId: "conversation", key: "ch:A", title: "Review" },
    };
    // Wait in `act` until the view listens to the new frame; a message sent before that can be dropped.
    const { unmount } = await act(async () => render(<PluginWebTabEditor input={input} />));
    const frame = screen.getByTitle("Review");
    const source = { postMessage: vi.fn() };
    Object.defineProperty(frame, "contentWindow", { value: source, configurable: true });
    const send = (revision: number | null, width = 640, initialComparisonKey?: string) =>
      act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: source as unknown as Window,
            data: {
              tag: FRAME_TAG,
              call: 1,
              op: "tab.review",
              args: { revision, initialComparisonKey, top: 40, left: 0, width, height: 400, key: "forged" },
            },
          }),
        );
      });
    await send(1, -20);
    await send(1, 640, "bad\nkey");
    expect(review).not.toHaveBeenCalled();
    await send(1);
    expect(await screen.findByText("preview for tab:conversation:1:ch:A/a")).toBeVisible();
    await send(1, 500);
    expect(review.mock.calls.filter((c) => c[3].kind === "open")).toHaveLength(1);
    await send(1, 0);
    expect(screen.getByText("preview for tab:conversation:1:ch:A/a")).not.toBeVisible();
    await send(1);
    expect(screen.getByText("preview for tab:conversation:1:ch:A/a")).toBeVisible();
    expect(review.mock.calls.filter((c) => c[3].kind === "open")).toHaveLength(1);
    await send(1, 640, "b");
    await waitFor(() => expect(review.mock.calls.filter((c) => c[3].kind === "preview")).toHaveLength(2));
    await send(2, 640, "b");
    expect(await screen.findByText("preview for tab:conversation:2:ch:A/b")).toBeVisible();
    await act(async () => {
      finishPreview();
      await pending;
    });
    expect(screen.queryByText("preview for tab:conversation:1:ch:A/b")).toBeNull();
    expect(screen.getByText("preview for tab:conversation:2:ch:A/b")).toBeVisible();
    await send(2, 400);
    expect(review.mock.calls.filter((c) => c[1].includes(":2:") && c[3].kind === "locate").map((c) => c[3])).toEqual([
      { kind: "locate", value: "b" },
    ]);
    expect(review.mock.calls.filter((c) => c[1].includes(":2:") && c[3].kind === "preview").map((c) => c[3])).toEqual([
      { kind: "preview", value: { rowKey: "test", comparisonKey: "b" } },
    ]);
    expect(screen.queryByText("preview for tab:conversation:1:ch:A/a")).toBeNull();
    await send(2, 400, "a");
    expect(await screen.findByText("preview for tab:conversation:2:ch:A/a")).toBeVisible();
    expect(review.mock.calls.filter((c) => c[3].kind === "open")).toHaveLength(2);
    await send(null);
    expect(screen.getByTitle("Review")).toBe(frame);
    await send(3);
    expect(await screen.findByText("preview for tab:conversation:3:ch:A/a")).toBeVisible();
    unmount();
    expect(review.mock.calls.filter((c) => c[3].kind === "close").map((c) => c[2])).toEqual([
      "tab:conversation:1:ch:A",
      "tab:conversation:2:ch:A",
      "tab:conversation:3:ch:A",
    ]);
  });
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
        iconData: null,
        params: JSON.stringify({ kind: "channel", id: "C123" }),
        badge: "accent",
        badgeTooltip: "2 mentions",
        focus: true,
        placement: "active",
      },
      iconSvg: null,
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
        iconData: null,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: false,
        placement: "splitRight",
      },
      iconSvg: null,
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
        iconData: null,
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
        iconData: null,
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
          iconData: null,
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
      data: { pluginId: plugin.id, tabId: "conversation", key: "ch:C123", title: "#backend-alerts", icon: "bell" },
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
          iconData: null,
          params: null,
          badge: "none",
          badgeText: null,
          badgeTooltip: "",
        },
        iconSvg: null,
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

    expect(frameA.getAttribute("src")).not.toContain("review=1");
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: winA,
          data: {
            tag: FRAME_TAG,
            call: 3,
            op: "tab.review",
            args: { revision: 1, left: 0, top: 0, width: 600, height: 400 },
          },
        }),
      );
    });
    await waitFor(() =>
      expect(postedA).toContainEqual(
        expect.objectContaining({ reply: 3, error: "this tab does not declare a review" }),
      ),
    );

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
        iconData: null,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: true,
        placement: "active",
      },
      iconSvg: null,
    });
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "thread",
        key: "th:1:2",
        title: "Thread",
        icon: null,
        iconData: null,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: true,
        placement: "active",
      },
      iconSvg: null,
    });
    clearWebTabs(plugin.id, "conversation");
    expect(useWebTabs.getState().tabs[webTabInputKey(plugin.id, "conversation", "ch:1")]).toBeUndefined();
    expect(useWebTabs.getState().tabs[webTabInputKey(plugin.id, "thread", "th:1:2")]).toBeDefined();
  });

  it("supports runtime package SVG icons and leading raster iconData with precedence and clearing", () => {
    const { plugin } = setupWebTabPlugin();
    const key = webTabInputKey(plugin.id, "conversation", "ch:brand");

    // 1. Open with both a package SVG and a leading raster iconData -> iconData takes precedence.
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "conversation",
        key: "ch:brand",
        title: "Engineering Team",
        icon: "web/icons/brand.svg",
        iconData: VALID_1X1_PNG,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: true,
        placement: "active",
      },
      iconSvg: BRAND_SVG,
    });
    const input: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key,
      data: {
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:brand",
        title: "Engineering Team",
        icon: "web/icons/brand.svg",
        iconSvg: BRAND_SVG,
        iconData: VALID_1X1_PNG,
      },
    };
    expect(pluginWebTabTitle(input)).toBe("Engineering Team");
    expect(pluginWebTabIcon(input)).toBe(VALID_1X1_PNG);

    // 2. Clearing iconData via "" falls back to the runtime package SVG (not stale input.data.iconData).
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:brand",
        patch: {
          title: null,
          icon: null,
          iconData: "",
          params: null,
          badge: null,
          badgeText: null,
          badgeTooltip: null,
        },
        iconSvg: null,
      });
    });
    expect(pluginWebTabIcon(input)).toBe(webTabSvgIconName(plugin.id, BRAND_SVG));

    // 3. Updating icon to a different package SVG registers and activates the new SVG.
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:brand",
        patch: {
          title: null,
          icon: "web/icons/linear.svg",
          iconData: null,
          params: null,
          badge: null,
          badgeText: null,
          badgeTooltip: null,
        },
        iconSvg: ALT_BRAND_SVG,
      });
    });
    expect(pluginWebTabIcon(input)).toBe(webTabSvgIconName(plugin.id, ALT_BRAND_SVG));

    // 4. Switching icon to a built-in name clears the previous package SVG.
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:brand",
        patch: {
          title: null,
          icon: "bell",
          iconData: null,
          params: null,
          badge: null,
          badgeText: null,
          badgeTooltip: null,
        },
        iconSvg: null,
      });
    });
    expect(pluginWebTabIcon(input)).toBe("bell");

    // 5. Clearing icon via "" falls back to the declared template icon.
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:brand",
        patch: {
          title: null,
          icon: "",
          iconData: null,
          params: null,
          badge: null,
          badgeText: null,
          badgeTooltip: null,
        },
        iconSvg: null,
      });
    });
    expect(pluginWebTabIcon(input)).toBe("review-comment");

    // 6. Client-side defence-in-depth ignores non-raster / SVG data URIs and non-string persisted fields.
    const unsafeRestored: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key: webTabInputKey(plugin.id, "conversation", "ch:restored"),
      data: {
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:restored",
        title: "Restored",
        iconData: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      },
    };
    expect(pluginWebTabIcon(unsafeRestored)).toBe("review-comment");

    // Malformed persisted session fields (e.g. `iconSvg: {}`) must not throw during icon lookup or hydration.
    const corruptedKey = webTabInputKey(plugin.id, "conversation", "ch:corrupted");
    const corruptedRestored: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key: corruptedKey,
      data: {
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:corrupted",
        title: "Corrupted",
        icon: [] as unknown as string,
        iconSvg: {} as unknown as string,
        iconData: 42 as unknown as string,
        badge: 99 as unknown as "accent",
        badgeTooltip: {} as unknown as string,
      },
    };
    expect(pluginWebTabIcon(corruptedRestored)).toBe("review-comment");
    render(
      <ToolWindowShownProvider value={true}>
        <PluginWebTabEditor input={corruptedRestored} />
      </ToolWindowShownProvider>,
    );
    expect(useWebTabs.getState().tabs[corruptedKey]).toMatchObject({
      icon: null,
      iconSvg: null,
      iconData: null,
      badge: null,
      badgeTooltip: null,
    });
  });

  it("keeps runtime icon markup and image data out of the saved session", () => {
    const { plugin, openInput } = setupWebTabPlugin();
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "conversation",
        key: "dm:avatar",
        title: "@alex",
        icon: "web/icons/brand.svg",
        iconData: VALID_1X1_PNG,
        params: null,
        badge: null,
        badgeTooltip: null,
        focus: true,
        placement: "active",
      },
      iconSvg: BRAND_SVG,
    });
    const [input] = openInput.mock.lastCall as unknown as [EditorInput];
    expect(JSON.stringify(input.data)).not.toContain("<svg");
    expect(JSON.stringify(input.data)).not.toContain("data:image");
    expect(pluginWebTabIcon(input)).toBe(VALID_1X1_PNG);

    // After a restart only the saved data is left: the tab shows its declared icon.
    act(() => clearWebTabs());
    expect(pluginWebTabIcon(input)).toBe("review-comment");
  });

  it("keeps plain-text accessible names, tooltips, and icons across Tabs, HiddenTabsPopup, and overflow menu", () => {
    const { plugin } = setupWebTabPlugin();
    const makeTab = (
      tabKey: string,
      title: string,
      opts: { icon?: string | null; iconSvg?: string | null; iconData?: string | null },
    ): TabItem => {
      handleRuntimeEvent({
        type: "openWebTab",
        pluginId: plugin.id,
        tab: {
          tabId: "conversation",
          key: tabKey,
          title,
          icon: opts.icon ?? null,
          iconData: opts.iconData ?? null,
          params: null,
          badge: null,
          badgeTooltip: null,
          focus: true,
          placement: "active",
        },
        iconSvg: opts.iconSvg ?? null,
      });
      const inputKey = webTabInputKey(plugin.id, "conversation", tabKey);
      const input: EditorInput = {
        kind: PLUGIN_WEB_TAB_EDITOR_KIND,
        key: inputKey,
        data: {
          pluginId: plugin.id,
          tabId: "conversation",
          key: tabKey,
          title,
          icon: opts.icon ?? null,
          iconSvg: opts.iconSvg ?? null,
          iconData: opts.iconData ?? null,
        },
      };
      const resolvedTitle = pluginWebTabTitle(input);
      return {
        id: inputKey,
        label: resolvedTitle,
        text: resolvedTitle,
        verbatim: true,
        icon: pluginWebTabIcon(input),
        tooltip: resolvedTitle,
      };
    };

    const items: TabItem[] = [
      makeTab("ch:builtin", "#general", { icon: "bell" }),
      makeTab("ch:svg", "#slack-brand", { icon: "web/icons/brand.svg", iconSvg: BRAND_SVG }),
      makeTab("dm:avatar", "@alex", { icon: "web/icons/brand.svg", iconSvg: BRAND_SVG, iconData: VALID_1X1_PNG }),
    ];

    // Simulate an overflowing horizontal strip where the 3rd tab is clipped off the right edge.
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute("role") === "tablist") return new DOMRect(0, 0, 260, 30);
      if (this.parentElement?.getAttribute("role") === "tablist") {
        const idx = [...this.parentElement.children].indexOf(this);
        return new DOMRect(idx * 150, 0, 150, 30);
      }
      return new DOMRect(0, 0, 1000, 600);
    });
    const scrollWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
    const clientWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute("role") === "tablist" ? 450 : 100;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute("role") === "tablist" ? 260 : 100;
      },
    });

    try {
      const onSelect = vi.fn();
      const { unmount } = render(
        <Tabs items={items} activeId={items[0]!.id} onSelect={onSelect} hiddenTabsOnly aria-label="Editor tabs" />,
      );

      // 1. Every tab's accessible name and tooltip stay exact plain text.
      const builtinTab = screen.getByRole("tab", { name: "#general" });
      const svgTab = screen.getByRole("tab", { name: "#slack-brand" });
      const rasterTab = screen.getByRole("tab", { name: "@alex" });
      expect(builtinTab).toHaveAttribute("data-tooltip", "#general");
      expect(svgTab).toHaveAttribute("data-tooltip", "#slack-brand");
      expect(rasterTab).toHaveAttribute("data-tooltip", "@alex");

      // 2. Package SVG tab renders decorative 14×14 <svg> containing the sanitized SVG markup.
      const svgEl = svgTab.querySelector("svg");
      expect(svgEl).not.toBeNull();
      expect(svgEl).toHaveAttribute("width", "14");
      expect(svgEl).toHaveAttribute("height", "14");
      expect(svgEl).toHaveAttribute("aria-hidden", "true");
      expect(svgEl!.innerHTML).toContain("#4A154B");

      // 3. Leading raster tab renders decorative 14×14 <img> with alt="" and aria-hidden="true".
      const imgEl = rasterTab.querySelector("img");
      expect(imgEl).not.toBeNull();
      expect(imgEl).toHaveAttribute("src", VALID_1X1_PNG);
      expect(imgEl).toHaveAttribute("width", "14");
      expect(imgEl).toHaveAttribute("height", "14");
      expect(imgEl).toHaveAttribute("alt", "");
      expect(imgEl).toHaveAttribute("aria-hidden", "true");

      // 4. HiddenTabsPopup shows clipped tabs with their leading icons and plain-text labels/tooltips.
      fireEvent.click(screen.getByRole("button", { name: "Show Hidden Tabs" }));
      const hiddenGrid = screen.getByRole("grid", { name: "Hidden Editor Tabs" });
      expect(within(hiddenGrid).getByText("#slack-brand")).toHaveAttribute("title", "#slack-brand");
      expect(within(hiddenGrid).getByText("@alex")).toHaveAttribute("title", "@alex");
      const hiddenImg = hiddenGrid.querySelector("img");
      expect(hiddenImg).not.toBeNull();
      expect(hiddenImg).toHaveAttribute("src", VALID_1X1_PNG);
      expect(hiddenImg).toHaveAttribute("alt", "");
      expect(hiddenImg).toHaveAttribute("aria-hidden", "true");
      unmount();

      // 5. Non-editor overflow Menu also renders plain-text labels and the leading raster icon.
      render(
        <Tabs items={items} activeId={items[0]!.id} onSelect={onSelect} hiddenTabsOnly={false} aria-label="Tabs" />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Show Hidden Tabs" }));
      const menu = screen.getByRole("menu", { name: "Tabs" });
      expect(within(menu).getByRole("menuitemcheckbox", { name: "#general" })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: "#slack-brand" })).toBeInTheDocument();
      const avatarMenuItem = within(menu).getByRole("menuitem", { name: "@alex" });
      expect(avatarMenuItem.querySelector("img")).toHaveAttribute("src", VALID_1X1_PNG);
    } finally {
      rectSpy.mockRestore();
      if (scrollWidthDesc) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidthDesc);
      else delete (HTMLElement.prototype as { scrollWidth?: unknown }).scrollWidth;
      if (clientWidthDesc) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidthDesc);
      else delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
    }
  });

  it("renders numbered pill badges, normalizes >99 to 99+, falls back to dot, and updates restored inactive tabs", () => {
    const { plugin } = setupWebTabPlugin();
    const restoredKey = webTabInputKey(plugin.id, "conversation", "ch:restored-bg");
    const restoredInput: EditorInput = {
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      key: restoredKey,
      data: {
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:restored-bg",
        title: "#support-storage",
      },
    };

    // Restored background tab has ONLY PluginWebTabTrailing mounted (never opened/focused yet).
    const { container } = render(<PluginWebTabTrailing input={restoredInput} />);
    expect(container).toBeEmptyDOMElement();

    // Live unread count pill update arrives from background sync/WebSocket -> renders blue pill "1"!
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:restored-bg",
        patch: {
          title: null,
          icon: null,
          iconData: null,
          params: null,
          badge: "accent",
          badgeText: "1",
          badgeTooltip: "1 unread message",
        },
        iconSvg: null,
      });
    });
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(container.querySelector("[data-tooltip='1 unread message']")).not.toBeNull();

    // Large counts normalize to "99+".
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:restored-bg",
        patch: {
          title: null,
          icon: null,
          iconData: null,
          params: null,
          badge: "accent",
          badgeText: "142",
          badgeTooltip: "142 unread messages",
        },
        iconSvg: null,
      });
    });
    expect(screen.getByText("99+")).toBeInTheDocument();

    // Empty badgeText switches cleanly back to a status dot.
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:restored-bg",
        patch: {
          title: null,
          icon: null,
          iconData: null,
          params: null,
          badge: "accent",
          badgeText: "",
          badgeTooltip: "Unread activity",
        },
        iconSvg: null,
      });
    });
    expect(screen.queryByText("99+")).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Unread activity" })).toBeInTheDocument();

    // Setting badge to "none" clears badgeText even if a non-empty badgeText arrives in the same patch.
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:restored-bg",
        patch: {
          title: null,
          icon: null,
          iconData: null,
          params: null,
          badge: "none",
          badgeText: "3",
          badgeTooltip: "",
        },
        iconSvg: null,
      });
    });
    expect(container).toBeEmptyDOMElement();

    // A later dot-only update must not resurrect the cleared badgeText.
    act(() => {
      handleRuntimeEvent({
        type: "updateWebTab",
        pluginId: plugin.id,
        tabId: "conversation",
        key: "ch:restored-bg",
        patch: {
          title: null,
          icon: null,
          iconData: null,
          params: null,
          badge: "accent",
          badgeText: null,
          badgeTooltip: "Unread activity",
        },
        iconSvg: null,
      });
    });
    expect(screen.queryByText("3")).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Unread activity" })).toBeInTheDocument();
  });
});
