import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: ((message: unknown) => void) | null = null;
  },
}));
const backend = vi.hoisted(() => ({ inspect: vi.fn(), recreate: vi.fn(), snapshot: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    dockerInspect: backend.inspect,
    dockerRecreateContainer: backend.recreate,
    dockerSnapshot: backend.snapshot,
  },
}));
import type { DockerContainer } from "@/platform/ipc";
import { SECRET_MASK } from "./containerEnv";
import { openContainerEnvEditor } from "./containerEnvDialog";
import { useDialogs } from "./dialogStack";
import { ServicesDialogHost } from "./dialogs";
import { useServices } from "./store";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const container = (id = "old-id", over: Partial<DockerContainer> = {}) =>
  ({
    id,
    name: "shop",
    image: "shop:latest",
    command: "serve",
    state: "running",
    status: "Up",
    ports: "18080->8080/tcp",
    createdAt: "",
    composeProject: "shop",
    composeService: "web",
    composeWorkingDir: "/work/shop",
    composeFiles: ["/work/shop/compose.yaml"],
    mounts: ["data"],
    networks: ["shop-net"],
    labels: {},
    ...over,
  }) as DockerContainer;

const inspect = JSON.stringify({
  Id: "old-id",
  Config: {
    Image: "shop:latest",
    Entrypoint: ["/entrypoint"],
    Cmd: ["serve", "--port", "8080"],
    Env: ["MODE=old", "API_TOKEN=old-secret"],
  },
  State: { Running: true, Restarting: false },
});

beforeEach(() => {
  const old = container();
  const rebuilt = container("new-id");
  backend.inspect.mockReset().mockResolvedValue(ok(inspect));
  backend.recreate.mockReset().mockResolvedValue(ok("new-id"));
  backend.snapshot.mockReset().mockResolvedValue(
    ok({
      availability: { kind: "ready", context: null },
      errors: [],
      containers: [rebuilt],
    }),
  );
  useServices.setState({
    settings: { connections: [{ id: "box", name: "Box", endpoint: { kind: "default" } }], registries: [] } as never,
    conns: {
      box: {
        snapshot: {
          availability: { kind: "ready", context: null },
          errors: [],
          containers: [old],
        } as never,
        loading: false,
        error: null,
      },
    },
    task: null,
  });
});

afterEach(() => {
  useDialogs.setState({ stack: [] });
});

async function open() {
  render(<ServicesDialogHost />);
  act(() => openContainerEnvEditor("box", container()));
  await screen.findByRole("dialog");
  await vi.waitFor(() => expect(screen.getByLabelText("Variable name 1")).toHaveValue("MODE"));
}

it("masks sensitive values, previews changes, and confirms a Compose recreate", async () => {
  await open();
  const token = screen.getByLabelText("Variable value 2");
  expect(token).toHaveAttribute("type", "password");
  expect(screen.queryByText("old-secret")).not.toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Variable value 1"), { target: { value: "new" } });
  fireEvent.change(token, { target: { value: "next-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview Changes" }));

  expect(screen.getAllByText("Changed")).toHaveLength(2);
  expect(screen.getAllByText(SECRET_MASK).length).toBeGreaterThanOrEqual(2);
  expect(screen.queryByText("next-secret")).not.toBeInTheDocument();
  expect(
    screen.getByText(/Only the 'web' Compose service will be recreated using a temporary override file/),
  ).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Rebuild Container" }));
  await vi.waitFor(() => expect(backend.recreate).toHaveBeenCalledOnce());
  expect(backend.recreate.mock.calls[0]!.slice(1, 4)).toEqual([
    { kind: "default" },
    "old-id",
    [
      { key: "MODE", value: "new" },
      { key: "API_TOKEN", value: "next-secret" },
    ],
  ]);
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("keeps the dialog open with an actionable rollback error", async () => {
  backend.recreate.mockResolvedValue({
    status: "error",
    error: {
      kind: "internal",
      message: "the replacement did not stay running. The previous container was restored.",
      data: null,
    },
  });
  await open();
  fireEvent.change(screen.getByLabelText("Variable value 1"), { target: { value: "new" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview Changes" }));
  fireEvent.click(screen.getByRole("button", { name: "Rebuild Container" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("previous container was restored");
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});
