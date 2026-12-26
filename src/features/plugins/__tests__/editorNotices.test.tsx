import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, assert, expect, it, vi } from "vitest";
import type { DecorationSet_Serialize as DecorationSet } from "@/bindings";
import { EditorBanners } from "@/editor/core/view/Banner";
import { registerAction } from "@/platform/actions";
import { deferred } from "@/test/deferred";
import { Icon } from "@/ui";
import { registerEditorBanner } from "@/workbench/contributions";
import * as ipc from "@/platform/ipc";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePlugins } from "../store";
import { projectMarkerIcon } from "../markerIcons";
import { setPluginDecorations, startPluginDecorations } from "../decorations";

function notice(setId: string, text: string, path = "/p/a", level = "warning"): DecorationSet {
  return {
    root: "/p",
    path,
    setId,
    tree: false,
    file: null,
    items: [],
    notice: {
      token: text,
      source: "Build tools",
      content: {
        text,
        level,
        icon: null,
        actions: [{ label: "Sync", command: "sync", argument: path, tooltip: "Sync this file", icon: null }],
      },
    },
  };
}

afterEach(() => {
  act(() => {
    setPluginDecorations("alpha", []);
    setPluginDecorations("beta", []);
  });
  vi.restoreAllMocks();
});

it("shows notices only for their path, in every split and on reopen, after built-ins in stable order", () => {
  setPluginDecorations("beta", [notice("a", "Third")]);
  setPluginDecorations("alpha", [notice("z", "Second"), notice("a", "First"), notice("a", "Elsewhere", "/p/b")]);
  const off = registerEditorBanner({ id: "host", order: 999, useBanner: () => ({ text: "Host" }) });
  try {
    const view = render(
      <>
        <EditorBanners path="/p/a" />
        <EditorBanners path="/p/a" />
      </>,
    );
    const order = () => screen.getAllByRole("status").map((node) => node.textContent);
    const expected = ["Host", "Build tools · FirstSync", "Build tools · SecondSync", "Build tools · ThirdSync"];
    expect(order()).toEqual([...expected, ...expected]);
    view.unmount();
    render(<EditorBanners path="/p/a" />);
    expect(order()).toEqual(expected);
    act(() => setPluginDecorations("alpha", [notice("a", "<b>Updated</b>", "/p/a", "error")]));
    expect(screen.getByText("<b>Updated</b>")).toBeTruthy();
    expect(order()).toHaveLength(3);
    act(() => setPluginDecorations("alpha", []));
    expect(order()).toEqual([expected[0], expected[3]]);
  } finally {
    act(off);
  }
});

it("dispatches the plugin action with its argument and dismisses the exact publication", async () => {
  const sync = vi.fn();
  const off = registerAction({ id: "plugin.alpha.sync", title: "Sync", run: ({ arg }) => sync(arg) });
  const dismiss = vi.spyOn(ipc.commands, "pluginDismissEditorNotice").mockResolvedValue({ status: "ok", data: null });
  try {
    setPluginDecorations("alpha", [notice("a", "Sync needed", "/p/a", "unknown")]);
    render(<EditorBanners path="/p/a" />);
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() => expect(sync).toHaveBeenCalledWith("/p/a"));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledWith("alpha", "Sync needed");
    act(() => setPluginDecorations("alpha", []));
    expect(screen.queryByRole("status")).toBeNull();
    act(() => setPluginDecorations("alpha", [notice("a", "New publication")]));
    expect(screen.getByText("New publication")).toBeTruthy();
  } finally {
    off();
  }
});

it("catches up a new window without resurrecting a notice cleared during the request", async () => {
  const pending = deferred<Record<string, DecorationSet[]>>();
  vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  vi.spyOn(ipc.commands, "pluginDecorationSets").mockReturnValue(pending.promise);
  const dispose = startPluginDecorations();
  try {
    render(<EditorBanners path="/p/a" />);
    act(() => setPluginDecorations("alpha", []));
    await act(async () => {
      pending.resolve({ alpha: [notice("a", "Stale")], beta: [notice("b", "Live")] });
      await pending.promise;
    });
    expect(screen.queryByText("Stale")).toBeNull();
    expect(screen.getByText("Live")).toBeTruthy();
  } finally {
    act(dispose);
  }
  expect(screen.queryByRole("status")).toBeNull();
});

it("drops a disabled plugin without its last event and catches up only when enabled here again", async () => {
  const original = usePlugins.getState();
  const { plugins } = await createMemoryPluginsBackend().list();
  assert.isDefined(plugins[0]);
  const alpha = { ...plugins[0], id: "alpha", enabled: true, status: "active" } as const;
  const beta = { ...alpha, id: "beta" };
  const pending = deferred<Record<string, DecorationSet[]>>();
  vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  const load = vi
    .spyOn(ipc.commands, "pluginDecorationSets")
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ alpha: [notice("a", "Restored")], beta: [notice("b", "Old")] });
  usePlugins.setState({ loaded: true, plugins: [alpha, beta] });
  const dispose = startPluginDecorations();
  try {
    setPluginDecorations("alpha", [notice("a", "Visible")]);
    setPluginDecorations("beta", [notice("b", "Other plugin")]);
    render(<EditorBanners path="/p/a" />);
    expect(screen.getByText("Visible")).toBeTruthy();
    act(() => usePlugins.setState({ plugins: [{ ...alpha, enabled: false, status: "disabled" }, beta] }));
    expect(screen.queryByText("Visible")).toBeNull();
    await act(async () => pending.resolve({ alpha: [notice("a", "Stale")] }));
    expect(screen.queryByText("Stale")).toBeNull();
    await act(async () => usePlugins.setState({ plugins: [alpha, beta] }));
    expect(screen.getByText("Restored")).toBeTruthy();
    expect(screen.getByText("Other plugin")).toBeTruthy();
    act(() => usePlugins.setState({ plugins: [beta] }));
    expect(screen.queryByText("Restored")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    act(dispose);
    usePlugins.setState(original, true);
  }
});

it("uses the level fallback until the plugin's declared icon is available", async () => {
  setPluginsBackend({
    ...createMemoryPluginsBackend(),
    assets: async () => [
      ["markerIcon/x/light", '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'] as [string, string],
    ],
  });
  const file = notice("a", "Outside sync", "/p/a", "error");
  file.notice!.content.icon = "icons/x.svg";
  setPluginDecorations("alpha", [file]);
  render(<EditorBanners path="/p/a" />);
  const icon = () => screen.getByRole("status").querySelector("svg");
  const reference = render(<Icon name="error" />);
  expect(icon()?.innerHTML).toEqual(reference.container.querySelector("svg")?.innerHTML);
  const off = projectMarkerIcon("alpha", { id: "x", icon: "icons/x.svg" });
  try {
    await waitFor(() => expect(icon()?.querySelector('circle[cx="8"][r="6"]')).toBeTruthy());
  } finally {
    off();
    setPluginsBackend(null);
  }
});
