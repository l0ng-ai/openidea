import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { EndpointEntry } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  searchEndpoints: vi.fn<(root: string | null) => Promise<EndpointEntry[]>>(),
  listeners: new Set<() => void>(),
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  searchEndpoints: (root: string | null) => mocks.searchEndpoints(root),
  onEndpointsChanged: (fn: () => void) => {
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
});
