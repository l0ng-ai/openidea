import { act, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Window as NativeWindow } from "@tauri-apps/api/window";
import { Webview } from "@tauri-apps/api/webview";
import { useProject } from "@/platform/project";
import { ToolWindowSurface } from "./DetachedToolWindow";

vi.mock("@/platform/auxWindow", () => ({ windowLabel: () => "main" }));

afterEach(() => {
  vi.restoreAllMocks();
  useProject.setState({ settings: null });
});

it.each(["float", "window"] as const)("%s follows the owner's native zoom until docked", async (mode) => {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const child = frame.contentWindow!;
  child.document.body.innerHTML = '<main id="tool-window"></main>';
  const open = vi.spyOn(window, "open").mockReturnValue(child);
  vi.spyOn(child, "close").mockImplementation(() => {});
  const setZoom = vi.fn().mockResolvedValue(undefined);
  const native = { destroy: vi.fn(), once: vi.fn() };
  vi.spyOn(NativeWindow, "getByLabel").mockResolvedValue(native as unknown as NativeWindow);
  const webview = { setZoom };
  const lookup = vi.spyOn(Webview, "getByLabel").mockResolvedValue(webview as unknown as Webview);
  const changeZoom = (zoom: number) => act(() => useProject.setState({ settings: { appearance: { zoom } } }));

  changeZoom(150);
  const panel = (detached?: typeof mode) => (
    <ToolWindowSurface id="project" title="Project" mode={detached}>
      Project
    </ToolWindowSurface>
  );
  const view = render(panel(mode));
  const popupUrl = open.mock.calls[0]![0] as URL;
  const serial = popupUrl.hash.split("-")[1];
  await waitFor(() => expect(setZoom).toHaveBeenLastCalledWith(1.5));
  expect(lookup).toHaveBeenCalledWith(`toolwindow-main-${serial}`);
  changeZoom(80);
  await waitFor(() => expect(setZoom).toHaveBeenLastCalledWith(0.8));
  changeZoom(100);
  await waitFor(() => expect(setZoom).toHaveBeenLastCalledWith(1));
  view.rerender(panel());
  await waitFor(() => expect(native.destroy).toHaveBeenCalledOnce());
  setZoom.mockClear();
  changeZoom(125);
  expect(setZoom).not.toHaveBeenCalled();
  frame.remove();
});
