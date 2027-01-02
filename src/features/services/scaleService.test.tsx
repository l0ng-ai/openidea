import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({ scale: vi.fn(), snapshot: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: { dockerComposeScale: backend.scale, dockerSnapshot: backend.snapshot },
}));
import type { DockerContainer } from "@/platform/ipc";
import { ServicesDialogHost } from "./dialogs";
import { nodeMenu } from "./ops";
import { useServices } from "./store";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const container = (id: string, over: Partial<DockerContainer> = {}) =>
  ({
    id,
    name: `shop-${id}`,
    state: "running",
    composeProject: "shop",
    composeService: "web",
    composeWorkingDir: "/work/shop",
    composeFiles: ["/work/shop/compose.yaml"],
    labels: {},
    ...over,
  }) as DockerContainer;
const oneOff = container("run", { labels: { "com.docker.compose.oneoff": "True" } });

const menuItem = (c: DockerContainer) =>
  nodeMenu({ conn: "box", node: { kind: "container", key: `container:${c.id}`, container: c } }).find(
    (i) => "label" in i && i.label === "Scale…",
  ) as { disabled: boolean; run: () => void } | undefined;

beforeEach(() => {
  backend.scale.mockReset().mockResolvedValue(ok(null));
  const snapshot = {
    availability: { kind: "ready", context: null },
    errors: [],
    containers: [
      container("web-1"),
      container("web-2", { state: "exited" }),
      oneOff,
      container("db-1", { composeService: "db" }),
      container("web-3", { composeProject: "other" }),
    ],
  };
  backend.snapshot.mockResolvedValue(ok(snapshot));
  useServices.setState({
    settings: { connections: [{ id: "box", name: "Box", endpoint: { kind: "default" } }], registries: [] } as never,
    conns: { box: { snapshot: snapshot as never, loading: false, error: null } },
    task: null,
  });
});

it("starts from the containers the service has and scales it to the number entered", async () => {
  render(<ServicesDialogHost />);
  const labels = { "com.docker.compose.project.environment_file": "/work/shop/a.env,/work/shop/b.env" };
  menuItem(container("web-1", { labels }))!.run();
  const field = await screen.findByRole("textbox", { name: "Number of containers:" });
  expect(field).toHaveValue("2");
  fireEvent.change(field, { target: { value: " 3 " } });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  await vi.waitFor(() => expect(backend.scale).toHaveBeenCalledOnce());
  expect(backend.scale.mock.calls[0]!.slice(1, 4)).toEqual([
    { kind: "default" },
    {
      project: "shop",
      service: "web",
      files: ["/work/shop/compose.yaml"],
      envFiles: ["/work/shop/a.env", "/work/shop/b.env"],
      workingDir: "/work/shop",
    },
    3,
  ]);
});

it("takes only a whole number of at least one container", async () => {
  render(<ServicesDialogHost />);
  menuItem(container("web-1"))!.run();
  const field = await screen.findByRole("textbox");
  for (const value of ["", "0", "-1", "1.5", "two", "1e3", "99999"]) {
    fireEvent.change(field, { target: { value } });
    expect(screen.getByRole("button", { name: "OK" }), value).toBeDisabled();
    fireEvent.submit(field.closest("form")!);
  }
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(backend.scale).not.toHaveBeenCalled();
});

it("is offered on the containers of a Compose service only", () => {
  expect(menuItem(container("web-1"))!.disabled).toBe(false);
  expect(menuItem(container("solo", { composeProject: null, composeService: null }))).toBeUndefined();
  expect(menuItem(oneOff)).toBeUndefined();
  expect(menuItem(container("dev", { labels: { "devcontainer.local_folder": "/work/shop" } }))).toBeUndefined();
});

it("is disabled without known Compose files and while Docker is busy", () => {
  expect(menuItem(container("web-1", { composeFiles: [] }))!.disabled).toBe(true);
  useServices.setState({ task: { title: "Pulling…", line: "", request: 1 as never } });
  expect(menuItem(container("web-1"))!.disabled).toBe(true);
});
