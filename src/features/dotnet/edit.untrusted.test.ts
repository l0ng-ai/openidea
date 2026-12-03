/**
 * Restricted Mode: every edit goes through `dotnet()` → `run_start`, which the backend refuses in an
 * untrusted project (`crates/ide-host/tests/rpc.rs` asserts that for `run_start`). Here the real
 * `dotnet()` wrapper meets that refusal: nothing is reloaded, the user gets the error, and no
 * process or file is involved.
 */
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runStart: vi.fn(async () => ({
    status: "error" as const,
    error: { kind: "unavailable", message: "Restricted Mode: trust this project to run it" },
  })),
  notify: vi.fn(),
  reload: vi.fn(async () => {}),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, runStart: mocks.runStart },
    ideEventsReady: async () => {},
    onIdeEvent: () => () => {},
  };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: unknown;
  },
}));
vi.mock("./store", async (orig) => ({ ...(await orig<typeof import("./store")>()), reloadDotnet: mocks.reload }));

import { provideNotificationService } from "@/workbench/contributions";
import { addProjectReference, addProjectsToSolution, removeProjectFromSolution, removeProjectReference } from "./edit";

beforeEach(() => {
  vi.clearAllMocks();
  provideNotificationService({ notify: mocks.notify });
});

it.each([
  ["add project to solution", () => addProjectsToSolution("/s/App.sln", ["/s/A/A.csproj"])],
  ["remove project from solution", () => removeProjectFromSolution("/s/App.sln", "/s/A/A.csproj")],
  ["add project reference", () => addProjectReference("/s/A/A.csproj", "/s/B/B.csproj")],
  ["remove project reference", () => removeProjectReference("/s/A/A.csproj", "/s/B/B.csproj")],
])("%s is refused in an untrusted project", async (_name, edit) => {
  await edit();
  expect(mocks.runStart).toHaveBeenCalledTimes(1);
  expect(mocks.notify).toHaveBeenCalledTimes(1);
  expect(mocks.notify.mock.calls[0]![0]).toMatchObject({
    level: "error",
    body: expect.stringContaining("Restricted Mode"),
  });
  expect(mocks.reload).not.toHaveBeenCalled();
});
