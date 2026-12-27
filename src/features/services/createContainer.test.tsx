import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
const backend = vi.hoisted(() => ({ snapshot: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: { dockerSnapshot: backend.snapshot },
}));
import { registerAction } from "@/platform/actions";
import type { DockerContainer, DockerImage, RunConfig } from "@/platform/ipc";
import { containerNameError, freeContainerName } from "./createContainer";
import { ServicesDialogHost } from "./dialogs";
import { nodeMenu } from "./ops";
import { dockerImageType, startedContainer } from "./runTypes";
import { useServices } from "./store";

const image = (repository: string, tag: string) => ({ id: "sha256:0a1b2c", repository, tag }) as DockerImage;
const withContainers = (...names: string[]) =>
  useServices.setState({
    conns: { box: { snapshot: { containers: names.map((name) => ({ name }) as DockerContainer) } } } as never,
  });

const run = vi.fn<(arg: unknown) => void>();
let dispose = () => {};
beforeEach(() => {
  run.mockReset();
  dispose = registerAction({ id: "run.runConfig", title: "Run", run: ({ arg }) => run(arg) });
  withContainers();
  render(<ServicesDialogHost />);
});
afterEach(() => {
  // The open dialogs outlive the rendered host.
  const cancel = screen.queryByRole("button", { name: "Cancel" });
  if (cancel) fireEvent.click(cancel);
  dispose();
});

async function openFor(img: DockerImage) {
  const items = nodeMenu({ conn: "box", node: { kind: "image", key: "image:x", image: img } });
  const item = items.find((i) => "label" in i && i.label === "Create Container…") as { run: () => void };
  await act(async () => item.run());
  await screen.findByRole("textbox", { name: "Container name" });
}
const field = (name: string) => screen.getByRole("textbox", { name });
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const runButton = () => screen.getByRole("button", { name: "Run" });
const started = () =>
  run.mock.calls[0]![0] as { config: RunConfig; onExit: (code: number | null, stopped: boolean) => void };

it("runs the image in the background on its own connection with the options entered", async () => {
  await openFor(image("ghcr.io/acme/db", "16"));
  expect(field("Container name")).toHaveValue("db");
  type("Container name", " orders ");
  type("Bind ports", "5432:5432, 9187:9187");
  type("Bind mounts", "./my data:/data");
  type("Container environment", "PASSWORD=a b; MODE=dev");
  type("Command", "postgres -c 'log_statement=all'");
  type("Run options", "--memory 512m");
  fireEvent.click(runButton());
  expect(run).toHaveBeenCalledOnce();
  const { config } = started();
  // Not kept as a configuration, which would become the selected one.
  expect(run).toHaveBeenCalledWith({ config, onExit: expect.any(Function) });
  expect(config).toMatchObject({ name: "orders", kind: "docker-image", target: "" });
  expect(config.command).toBe(
    "docker run -d --name orders -p 5432:5432 -p 9187:9187 " +
      "-v './my data:/data' -e 'PASSWORD=a b' -e MODE=dev --memory 512m ghcr.io/acme/db:16 postgres -c log_statement=all",
  );
  expect(startedContainer(config)).toEqual({ conn: "box", name: "orders" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("refuses the name of an existing container", async () => {
  withContainers("redis", "redis-2", "cache");
  await openFor(image("redis", "7"));
  expect(field("Container name")).toHaveValue("redis-3");
  type("Container name", "cache ");
  expect(screen.getByRole("alert")).toHaveTextContent("A container named 'cache' already exists.");
  expect(runButton()).toBeDisabled();
  fireEvent.keyDown(field("Container name"), { key: "Enter" });
  expect(run).not.toHaveBeenCalled();
  type("Container name", "cache-2");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.keyDown(field("Container name"), { key: "Enter" });
  expect(started().config.params).toMatchObject({ containerName: "cache-2" });
});

it("refuses a name taken while the dialog is open", async () => {
  await openFor(image("redis", "7"));
  expect(runButton()).toBeEnabled();
  act(() => withContainers("redis"));
  expect(runButton()).toBeDisabled();
});

it("comes back with what was entered when the container did not start", async () => {
  await openFor(image("redis", "7"));
  type("Container name", "cache");
  type("Bind ports", "6379:6379");
  fireEvent.click(runButton());
  const { onExit } = started();
  act(() => onExit(0, false));
  act(() => onExit(null, true));
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => onExit(125, false));
  expect(screen.getByText(/^The container did not start/)).toBeInTheDocument();
  expect(field("Container name")).toHaveValue("cache");
  expect(field("Bind ports")).toHaveValue("6379:6379");
  expect(runButton()).toBeEnabled();
  // Docker keeps the container it could not start.
  act(() => withContainers("cache"));
  expect(screen.getByRole("alert")).toHaveTextContent("A container named 'cache' already exists.");
});

it("reveals no container when the run failed, as the name may be another's", async () => {
  await openFor(image("redis", "7"));
  fireEvent.click(runButton());
  const { config } = started();
  backend.snapshot.mockReset().mockReturnValue(new Promise(() => {}));
  dockerImageType.exited!(config, 125);
  expect(backend.snapshot).not.toHaveBeenCalled();
  dockerImageType.exited!(config, 0);
  expect(backend.snapshot).toHaveBeenCalledOnce();
});

it.each([
  ["an untagged image", image("<none>", "<none>"), "container"],
  ["an image pulled by digest", image("redis", "<none>"), "redis"],
])("runs %s by id", async (_, img, name) => {
  await openFor(img);
  expect(field("Container name")).toHaveValue(name);
  fireEvent.click(runButton());
  expect(started().config.params).toMatchObject({ image: "sha256:0a1b2c", containerName: name });
});

it("accepts only names Docker does", () => {
  const none = new Set<string>();
  for (const name of ["db", "Db_1.a-b", "0a"]) expect(containerNameError(name, none)).toBeNull();
  for (const name of ["", "a", "-db", ".db", "my db", "db/1", "бд"])
    expect(containerNameError(name, none)).not.toBeNull();
  // Names are case-sensitive.
  expect(containerNameError("DB", new Set(["db"]))).toBeNull();
  expect(freeContainerName(image("registry.example.com:5000/a/web", "1.0"), none)).toBe("web");
});
