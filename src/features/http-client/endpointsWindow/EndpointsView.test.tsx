import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { EndpointEntry } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  searchEndpoints: vi.fn<(root: string | null) => Promise<EndpointEntry[]>>(),
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  searchEndpoints: (root: string | null) => mocks.searchEndpoints(root),
}));

const { EndpointsHeaderActions, EndpointsView } = await import("./EndpointsView");
const { resetEndpointsView, useEndpointsView, useEndpointsViewOptions } = await import("./viewState");
const { refreshEndpoints, useEndpoints } = await import("./store");

const project = {
  root: "/p",
  name: "shop",
  workspace: { projects: ["/p/api", "/p/web"] },
} as unknown as ReturnType<typeof useProject.getState>["project"];

const entry = (url: string, path: string, line: number): EndpointEntry => ({
  method: "GET",
  url,
  controller: "Controller",
  methodName: "handle",
  path,
  rel: path,
  line,
  col: 0,
});

const ENTRIES = [
  entry("/orders", "/p/api/Orders.java", 1),
  entry("/orders/{id}", "/p/api/Orders.java", 5),
  entry("/users", "/p/api/Users.java", 1),
  entry("/home", "/p/web/Home.java", 1),
];

const shown = (url: string) => screen.queryByText(url) !== null;

async function open(entries: EndpointEntry[] = ENTRIES) {
  const last = entries[entries.length - 1]!.url;
  mocks.searchEndpoints.mockResolvedValue(entries);
  useProject.setState({ project });
  render(
    <>
      <EndpointsHeaderActions />
      <EndpointsView />
    </>,
  );
  await screen.findByText(last);
}

describe("Endpoints tool window: Expand All / Collapse All", () => {
  const initialOptions = useEndpointsViewOptions.getState();

  afterEach(() => {
    act(() => {
      resetEndpointsView();
      useEndpointsViewOptions.setState(initialOptions, true);
      useEndpoints.setState({ endpoints: [], loading: false, loaded: false, error: null });
      useProject.setState({ project: null });
    });
    mocks.searchEndpoints.mockReset();
  });

  it("collapses every module and expands them again from the toolbar, as IDEA's tree actions do", async () => {
    await open();
    expect(screen.getByText("api")).toBeVisible();
    expect(screen.getByText("web")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(["/orders", "/orders/{id}", "/users", "/home"].some(shown)).toBe(false);
    expect(screen.getByText("api")).toBeVisible();
    expect(screen.getByText("web")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(["/orders", "/orders/{id}", "/users", "/home"].every(shown)).toBe(true);
  });

  it("also collapses and expands the file nodes when grouped by file", async () => {
    act(() => useEndpointsViewOptions.setState({ groupByFile: true }));
    await open();
    expect(screen.getByText("Orders.java")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(screen.queryByText("Orders.java")).toBeNull();

    // Expanding one module by hand shows its files still collapsed.
    const api = screen.getByText("api").closest("[role=treeitem]")!;
    fireEvent.mouseDown(api.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(screen.getByText("Orders.java")).toBeVisible();
    expect(screen.getByText("Users.java")).toBeVisible();
    expect(shown("/orders")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(["/orders", "/orders/{id}", "/users", "/home"].every(shown)).toBe(true);
  });

  it("keeps collapsed modules collapsed after a refresh, and a module that appears later expanded", async () => {
    await open(ENTRIES.slice(0, 3));
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(shown("/orders")).toBe(false);

    mocks.searchEndpoints.mockResolvedValue(ENTRIES);
    await act(() => refreshEndpoints());
    expect(shown("/orders")).toBe(false);
    expect(shown("/home")).toBe(true);
  });

  it("is disabled while no endpoint is shown, and enabled once some are", async () => {
    mocks.searchEndpoints.mockResolvedValue([]);
    useProject.setState({ project });
    render(<EndpointsHeaderActions />);
    await act(() => refreshEndpoints());
    expect(screen.getByRole("button", { name: "Collapse All" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Expand All" })).toBeDisabled();

    mocks.searchEndpoints.mockResolvedValue(ENTRIES);
    await act(() => refreshEndpoints());
    expect(screen.getByRole("button", { name: "Collapse All" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Expand All" })).toBeEnabled();

    // A search that matches nothing leaves nothing to expand or collapse.
    act(() => useEndpointsView.setState({ query: "no-such-endpoint" }));
    expect(screen.getByRole("button", { name: "Collapse All" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Expand All" })).toBeDisabled();
  });

  it("shows a module hidden by the Module filter collapsed once it is shown again", async () => {
    await open();
    act(() => useEndpointsView.setState({ hiddenModules: new Set(["web"]) }));
    expect(shown("/home")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));

    act(() => useEndpointsView.setState({ hiddenModules: new Set() }));
    expect(screen.getByText("web")).toBeVisible();
    expect(shown("/home")).toBe(false);
  });
});
