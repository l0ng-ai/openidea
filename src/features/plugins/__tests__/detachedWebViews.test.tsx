import { readFileSync } from "node:fs";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PluginInfo } from "@/bindings";
import { PopupDocument, registerPopupDocument } from "@/ui/popupDocument";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePlugins } from "../store";
import { FRAME_TAG } from "../views/frame";
import { WebView } from "../views/WebView";
import { deliverViewMessage } from "../views/viewStore";

const bridge = readFileSync("public/tool-window.js", "utf8");

it("keeps a web view connected through detach, reload and re-dock without accepting another window", async () => {
  const viewEvent = vi.fn(async () => {});
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank", viewEvent });
  usePlugins.setState({
    plugins: [{ id: "acme.draw", hasCode: true, enabled: true, capabilities: [] } as unknown as PluginInfo],
  });
  const view = render(<WebView pluginId="acme.draw" view="draw" label="Draw" />);
  const popup = document.body.appendChild(document.createElement("iframe"));
  const child = popup.contentWindow!;
  new Function("window", "document", bridge)(child, child.document);
  const unregister = registerPopupDocument(child.document);
  try {
    const frame = await waitFor(() => {
      const found = view.container.querySelector("iframe");
      expect(found).not.toBeNull();
      return found!;
    });
    const send = (host: Window, text: string, source = frame.contentWindow) =>
      host.dispatchEvent(new MessageEvent("message", { source, data: { tag: FRAME_TAG, text } }));

    send(window, "docked");
    expect(viewEvent).toHaveBeenCalledTimes(1);
    child.document.body.append(view.container);
    const posted: unknown[] = [];
    vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation((message: unknown) => void posted.push(message));
    act(() => fireEvent.load(frame));
    expect(posted.some((message) => !!(message as { theme?: unknown }).theme)).toBe(true);
    send(child, "detached");
    expect(viewEvent).toHaveBeenCalledTimes(2);
    send(window, "former parent");
    send(child, "wrong source", window);
    expect(viewEvent).toHaveBeenCalledTimes(2);

    posted.length = 0;
    deliverViewMessage("acme.draw", "draw", "detached reply");
    expect(posted).toEqual([{ tag: FRAME_TAG, text: "detached reply" }]);
    act(() => fireEvent.load(frame));
    posted.length = 0;
    deliverViewMessage("acme.draw", "draw", "after reload");
    expect(posted).toEqual([{ tag: FRAME_TAG, text: "after reload" }]);

    document.body.append(view.container);
    const docked: unknown[] = [];
    vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation((message: unknown) => void docked.push(message));
    act(() => fireEvent.load(frame));
    docked.length = 0;
    send(window, "redocked");
    send(child, "stale popup");
    expect(viewEvent).toHaveBeenCalledTimes(3);
    deliverViewMessage("acme.draw", "draw", "docked reply");
    expect(docked).toEqual([{ tag: FRAME_TAG, text: "docked reply" }]);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    unregister();
    view.unmount();
    send(window, "unmounted");
    expect(viewEvent).toHaveBeenCalledTimes(3);
  } finally {
    document.body.append(view.container);
    view.unmount();
    unregister();
    popup.remove();
    setPluginsBackend(null);
    usePlugins.setState({ plugins: [] });
    vi.restoreAllMocks();
  }
});

it("keeps the detached page's own URL until the view closes", async () => {
  const detachedUrl = "http://127.0.0.1:51234/a-token/acme.draw/rev/web/index.html";
  const webPageUrl = vi.fn(async (_pluginId: string, _view: string, detachedFrame?: string) =>
    detachedFrame ? detachedUrl : "openidea-plugin://localhost/acme.draw/rev/web/index.html",
  );
  const releaseWebPage = vi.fn(async (_detachedFrame: string) => {});
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl, releaseWebPage });
  const plugin = { id: "acme.draw", hasCode: true, enabled: true, capabilities: [] } as unknown as PluginInfo;
  usePlugins.setState({ plugins: [plugin] });
  const popup = document.body.appendChild(document.createElement("iframe"));
  const child = popup.contentWindow!;
  const view = render(
    <PopupDocument.Provider value={child.document}>
      <WebView pluginId="acme.draw" view="draw" label="Draw" />
    </PopupDocument.Provider>,
  );
  try {
    const frame = await waitFor(() => {
      const found = view.container.querySelector("iframe");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(frame.src).toBe(detachedUrl);
    const frameKey = webPageUrl.mock.calls[0]![2]!;
    expect(webPageUrl).toHaveBeenCalledWith("acme.draw", "draw", expect.any(String));

    // The plugin list is read again: the page stays.
    act(() => usePlugins.setState({ plugins: [{ ...plugin }] }));
    await waitFor(() => expect(webPageUrl).toHaveBeenCalledTimes(2));
    expect(webPageUrl).toHaveBeenLastCalledWith("acme.draw", "draw", frameKey);
    expect(view.container.querySelector("iframe")).toBe(frame);
    expect(releaseWebPage).not.toHaveBeenCalled();

    view.unmount();
    expect(releaseWebPage.mock.calls).toEqual([[frameKey]]);
  } finally {
    view.unmount();
    popup.remove();
    setPluginsBackend(null);
    usePlugins.setState({ plugins: [] });
    vi.restoreAllMocks();
  }
});
