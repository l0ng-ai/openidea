import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

// #9060: Push Image… on an image, as in IntelliJ IDEA's Docker integration.
const backend = vi.hoisted(() => ({ push: vi.fn(), snapshot: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: { dockerPush: backend.push, dockerSnapshot: backend.snapshot },
}));
import type { DockerImage } from "@/platform/ipc";
import { ServicesDialogHost } from "./dialogs";
import type { DockerTarget } from "./model";
import { nodeMenu } from "./ops";
import { useServices } from "./store";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const image = { id: "sha256:abc", repository: "app", tag: "latest" } as DockerImage;
const target: DockerTarget = { conn: "box", node: { kind: "image", key: "image:abc", image } as never };

beforeEach(() => {
  backend.push.mockReset().mockResolvedValue(ok(null));
  backend.snapshot.mockResolvedValue(ok({ availability: { kind: "ready", context: null }, errors: [] }));
  useServices.setState({
    settings: { connections: [{ id: "box", name: "Box", endpoint: { kind: "default" } }], registries: [] } as never,
    conns: {},
    task: null,
  });
});

it("pushes the image under the name entered, starting from its own", async () => {
  render(<ServicesDialogHost />);
  const push = nodeMenu(target).find((i) => "label" in i && i.label === "Push Image…") as { run: () => void };
  push.run();
  const field = await screen.findByRole("textbox");
  expect(field).toHaveValue("app:latest");
  fireEvent.change(field, { target: { value: "registry.example.com/team/app:1.0" } });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  await vi.waitFor(() => expect(backend.push).toHaveBeenCalledOnce());
  expect(backend.push.mock.calls[0]!.slice(2, 4)).toEqual(["app:latest", "registry.example.com/team/app:1.0"]);
});
