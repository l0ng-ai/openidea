import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { EndpointEntry } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  searchEndpoints: vi.fn<(root: string | null) => Promise<EndpointEntry[]>>(),
  listeners: new Set<(providersChanged?: boolean) => void>(),
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  searchEndpoints: (root: string | null) => mocks.searchEndpoints(root),
  onEndpointsChanged: (fn: (providersChanged?: boolean) => void) => {
    mocks.listeners.add(fn);
    return () => mocks.listeners.delete(fn);
  },
}));

const { installEndpointsStore, refreshEndpoints, useEndpoints } = await import("./store");

const project = (root: string, name: string) =>
  ({ root, name, folders: [{ root, name }] }) as unknown as ReturnType<typeof useProject.getState>["project"];

const sample = (url: string, path: string): EndpointEntry => ({
  method: "GET",
  url,
  controller: "ApiController",
  methodName: "list",
  path,
  rel: "src/Api.java",
  line: 10,
  col: 2,
});

describe("Endpoints tool window store", () => {
  let dispose: (() => void) | null = null;

  afterEach(() => {
    dispose?.();
    dispose = null;
    useProject.setState({ project: null });
    useEndpoints.setState({ endpoints: [], loading: false, loaded: false, error: null });
    mocks.searchEndpoints.mockReset();
    mocks.listeners.clear();
  });

  it("ignores stale rejections and stale resolutions across project switches", async () => {
    const onProjectChange = vi.fn();
    useProject.setState({ project: project("/a", "a") });
    dispose = installEndpointsStore(onProjectChange);

    let rejectA!: (err: Error) => void;
    mocks.searchEndpoints.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectA = reject;
      }),
    );
    const pending = refreshEndpoints();
    expect(useEndpoints.getState().loading).toBe(true);

    // Switching projects invalidates the in-flight request and resets state.
    useProject.setState({ project: project("/b", "b") });
    expect(onProjectChange).toHaveBeenCalledTimes(1);
    expect(useEndpoints.getState()).toMatchObject({ endpoints: [], loading: false, loaded: false, error: null });

    // Even if we switch back to /a before the first request settles, its rejection must be ignored.
    useProject.setState({ project: project("/a", "a") });
    rejectA(new Error("boom"));
    await pending;
    expect(useEndpoints.getState()).toMatchObject({ endpoints: [], loading: false, loaded: false, error: null });
  });

  it("refreshes on onEndpointsChanged only after the window has loaded", async () => {
    useProject.setState({ project: project("/a", "a") });
    dispose = installEndpointsStore();
    mocks.searchEndpoints.mockResolvedValue([sample("/items", "/a/src/Api.java")]);

    // Never loaded yet -> provider change should not trigger a search.
    mocks.listeners.forEach((fn) => fn());
    expect(mocks.searchEndpoints).not.toHaveBeenCalled();

    await refreshEndpoints();
    expect(useEndpoints.getState().endpoints).toHaveLength(1);
    expect(mocks.searchEndpoints).toHaveBeenCalledTimes(1);

    // Once loaded -> provider change triggers a refresh.
    mocks.listeners.forEach((fn) => fn());
    await vi.waitFor(() => expect(mocks.searchEndpoints).toHaveBeenCalledTimes(2));
  });

  it("runs one pass at a time while changes keep coming, showing each and ending with the newest (#13782)", async () => {
    useProject.setState({ project: project("/a", "a") });
    dispose = installEndpointsStore();
    const passes: ((found: EndpointEntry[]) => void)[] = [];
    mocks.searchEndpoints.mockImplementation(() => new Promise((resolve) => passes.push(resolve)));
    const urls = () => useEndpoints.getState().endpoints.map((e) => e.entry.url);
    const changed = () => mocks.listeners.forEach((fn) => fn());

    const opened = refreshEndpoints();
    for (let pass = 1; pass <= 5; pass++) {
      // Several changes arrive during every pass.
      for (let i = 0; i < 4; i++) changed();
      expect(passes).toHaveLength(pass);
      passes[pass - 1]!([sample(`/v${pass}`, "/a/src/Api.java")]);
      // oxlint-disable-next-line no-await-in-loop -- the passes follow each other
      await vi.waitFor(() => expect(passes).toHaveLength(pass + 1));
      expect(urls()).toEqual([`/v${pass}`]);
      expect(useEndpoints.getState()).toMatchObject({ loading: true, loaded: true });
    }
    passes[5]!([sample("/last", "/a/src/Api.java")]);
    await opened;
    expect(urls()).toEqual(["/last"]);
    expect(useEndpoints.getState().loading).toBe(false);
    expect(passes).toHaveLength(6);

    changed();
    expect(passes).toHaveLength(7);
  });

  it("starts over when a plugin's provider is replaced, keeping its rows until it answers", async () => {
    useProject.setState({ project: project("/a", "a") });
    dispose = installEndpointsStore();
    const java = sample("/java", "/a/src/Api.java");
    const plugin = sample("/plugin", "/a/config/routes.rb");
    mocks.searchEndpoints.mockResolvedValueOnce([java, plugin]);
    await refreshEndpoints();
    const passes: ((found: EndpointEntry[]) => void)[] = [];
    mocks.searchEndpoints.mockImplementation(() => new Promise((resolve) => passes.push(resolve)));
    const urls = () => useEndpoints.getState().endpoints.map((e) => e.entry.url);

    // An updated plugin's provider is removed, then registered again.
    mocks.listeners.forEach((fn) => fn(true));
    mocks.listeners.forEach((fn) => fn(true));
    expect(passes).toHaveLength(2);
    passes[0]!([java]);
    await new Promise((resolve) => setTimeout(resolve));
    expect(urls()).toEqual(["/java", "/plugin"]);
    passes[1]!([java, plugin]);
    await vi.waitFor(() => expect(useEndpoints.getState().loading).toBe(false));
    expect(urls()).toEqual(["/java", "/plugin"]);
  });

  it("drops what it is reading at the next change once a workspace member is removed", async () => {
    const workspace = (...roots: string[]) =>
      ({ ...project("/ws", "ws"), workspace: { projects: roots } }) as unknown as ReturnType<typeof project>;
    useProject.setState({ project: workspace("/a", "/b") });
    dispose = installEndpointsStore();
    const passes: ((found: EndpointEntry[]) => void)[] = [];
    mocks.searchEndpoints.mockImplementation(() => new Promise((resolve) => passes.push(resolve)));
    const old = refreshEndpoints();
    useProject.setState({ project: workspace("/a") });
    mocks.listeners.forEach((fn) => fn());
    expect(passes).toHaveLength(2);
    passes[0]!([sample("/removed", "/b/src/Api.java")]);
    await old;
    expect(useEndpoints.getState()).toMatchObject({ endpoints: [], loading: true, loaded: false });
    passes[1]!([sample("/kept", "/a/src/Api.java")]);
    await vi.waitFor(() => expect(useEndpoints.getState().endpoints.map((e) => e.entry.url)).toEqual(["/kept"]));
  });
});
