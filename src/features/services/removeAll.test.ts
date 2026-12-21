import { beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
  snapshot: vi.fn(),
  remove: vi.fn(),
  compose: vi.fn(),
}));
const ask = vi.hoisted(() => ({ confirm: vi.fn(), confirmChecked: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    dockerSnapshot: backend.snapshot,
    dockerRemove: backend.remove,
    dockerComposeOp: backend.compose,
  },
}));
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  confirm: ask.confirm,
  confirmChecked: ask.confirmChecked,
}));
import type { DockerContainer, DockerImage, DockerVolume } from "@/platform/ipc";
import type { DockerTarget } from "./model";
import { canRemoveAll, removeAll } from "./ops";
import { useServices } from "./store";

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const box = { id: "box", name: "Box", endpoint: { kind: "default" } };
const image = (id: string, tag: string): DockerTarget => ({
  conn: "box",
  node: { kind: "image", key: `image:${id}`, image: { id, repository: "app", tag } as DockerImage },
});
const container = (id: string, state: string): DockerTarget => ({
  conn: "box",
  node: { kind: "container", key: `container:${id}`, container: { id, name: id, state } as DockerContainer },
});
const volume = (name: string): DockerTarget => ({
  conn: "box",
  node: { kind: "volume", key: `volume:${name}`, volume: { name } as DockerVolume },
});
const compose = (project: string): DockerTarget => ({
  conn: "box",
  node: { kind: "compose", key: `compose:${project}`, project, containers: [] },
});

beforeEach(() => {
  for (const f of [...Object.values(backend), ...Object.values(ask)]) f.mockReset();
  backend.snapshot.mockResolvedValue(ok({ availability: { kind: "ready", context: null }, errors: [] }));
  backend.remove.mockResolvedValue(ok(null));
  useServices.setState({ settings: { connections: [box], registries: [] } as never, conns: {}, task: null });
});

describe("Delete… on several selected Docker objects", () => {
  it("asks once and removes the images in one call", async () => {
    ask.confirmChecked.mockResolvedValue({ checked: false });
    await removeAll([image("i1", "a"), image("i2", "b"), image("i3", "c")]);

    expect(ask.confirmChecked).toHaveBeenCalledTimes(1);
    expect(ask.confirmChecked.mock.calls[0]![0]).toMatchObject({
      title: "Delete Images",
      message: "Delete 3 images?",
      checkbox: expect.any(String),
    });
    expect(backend.remove).toHaveBeenCalledTimes(1);
    expect(backend.remove.mock.calls[0]!.slice(1)).toEqual(["image", ["i1", "i2", "i3"], false]);
  });

  it("forces the images when asked, and removes nothing when cancelled", async () => {
    ask.confirmChecked.mockResolvedValueOnce({ checked: true }).mockResolvedValueOnce(null);
    await removeAll([image("i1", "a"), image("i2", "b")]);
    expect(backend.remove.mock.calls[0]!.slice(1)).toEqual(["image", ["i1", "i2"], true]);

    await removeAll([image("i1", "a"), image("i2", "b")]);
    expect(backend.remove).toHaveBeenCalledTimes(1);
  });

  it("removes one image id once when several of its tags are selected", async () => {
    ask.confirmChecked.mockResolvedValue({ checked: false });
    await removeAll([image("i1", "a"), image("i1", "b")]);
    expect(backend.remove.mock.calls[0]!.slice(1)).toEqual(["image", ["i1"], false]);
  });

  it("removes mixed kinds per kind, containers first, stopping running ones", async () => {
    ask.confirmChecked.mockResolvedValue({ checked: false });
    await removeAll([volume("data"), container("c1", "running"), container("c2", "exited"), image("i1", "a")]);

    expect(ask.confirmChecked.mock.calls[0]![0]).toMatchObject({
      title: "Delete Docker Objects",
      message: "Delete 4 Docker objects? The running containers will be stopped.",
    });
    expect(backend.remove.mock.calls.map((c) => c.slice(1))).toEqual([
      ["container", ["c1", "c2"], true],
      ["image", ["i1"], false],
      ["volume", ["data"], false],
    ]);
  });

  it("takes Compose projects only on their own", () => {
    expect(canRemoveAll([compose("a"), compose("b")])).toBe(true);
    expect(canRemoveAll([compose("a"), image("i1", "a")])).toBe(false);
    expect(canRemoveAll([image("i1", "a"), null])).toBe(false);
    expect(canRemoveAll([])).toBe(false);
  });

  it("asks once before Compose Down on several projects", async () => {
    ask.confirm.mockResolvedValue(false);
    await removeAll([compose("a"), compose("b")]);
    expect(ask.confirm).toHaveBeenCalledTimes(1);
    expect(ask.confirm.mock.calls[0]![0]).toMatchObject({
      message: "Stop and remove the containers and networks of 2 Compose projects?",
    });
    expect(backend.compose).not.toHaveBeenCalled();
  });
});
