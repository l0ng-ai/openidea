import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

type Handler = (e: unknown) => void;
const handlers = new Map<string, Handler[]>();
const loadBrowsers = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  onIdeEvent: (kind: string, h: Handler) => {
    handlers.set(kind, [...(handlers.get(kind) ?? []), h]);
    return () =>
      handlers.set(
        kind,
        (handlers.get(kind) ?? []).filter((x) => x !== h),
      );
  },
}));
vi.mock("./browsers", async (original) => ({
  ...(await original<typeof import("./browsers")>()),
  webUrl: async () => "http://127.0.0.1/p/page.html",
  loadBrowsers,
}));

const { WebEditor } = await import("./WebEditor");
const { useWebPreview } = await import("./browsers");
const { DEFAULT_WEB_SETTINGS, updateWebSettings, useWebSettings } = await import("./settings");
const { useProject } = await import("@/platform/project");

const emit = (kind: string, e: unknown) => act(() => handlers.get(kind)?.forEach((h) => h(e)));
const fsChanged = (modified: string[]) => emit("fsChanged", { created: [], modified, removed: [] });

describe("the built-in HTML preview", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    useWebSettings.setState(DEFAULT_WEB_SETTINGS, true);
    useWebPreview.setState({});
  });

  it("reloads for the page and its web resources, not for unrelated files", async () => {
    vi.useFakeTimers();
    try {
      useProject.setState({ project: { root: "/p" } as never });
      useWebPreview.setState({ t: true });
      const { container } = render(
        <WebEditor path="/p/page.html" tabId="t">
          <div />
        </WebEditor>,
      );
      await act(async () => {});
      const frame = () => container.querySelector("iframe");
      const first = frame();
      expect(first).toBeTruthy();
      fsChanged(["/p/notes.txt", "/p/README.md"]);
      act(() => vi.advanceTimersByTime(1000));
      expect(frame()).toBe(first);
      fsChanged(["/p/style.css"]);
      act(() => vi.advanceTimersByTime(1000));
      expect(frame()).not.toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requests installed browsers when the editor mounts", () => {
    loadBrowsers.mockClear();
    render(
      <WebEditor path="/p/page.html" tabId="t">
        <div />
      </WebEditor>,
    );
    expect(loadBrowsers).toHaveBeenCalledTimes(1);
  });

  it("shows the browser bar only while the browser popup setting is on", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    const { container } = render(
      <WebEditor path="/p/page.html" tabId="t">
        <div data-testid="editor" />
      </WebEditor>,
    );
    const toolbar = () => container.querySelector('[role="toolbar"]');
    expect(toolbar()).toBeTruthy();

    act(() => updateWebSettings({ showBrowserPopup: false }));
    expect(toolbar()).toBeNull();
    expect(container.querySelector('[data-testid="editor"]')).toBeTruthy();

    act(() => updateWebSettings({ showBrowserPopup: true }));
    expect(toolbar()).toBeTruthy();
  });
});
