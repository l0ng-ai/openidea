import { expect, it, vi } from "vitest";
import type { EditorReadyResult } from "@/platform/auxWindow";
import { openLightweightEditor } from "./openLightweightEditor";

const mocks = vi.hoisted(() => ({
  listener: undefined as ((event: { payload: EditorReadyResult }) => void) | undefined,
  open: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    listen: async (_event: string, listener: (event: { payload: EditorReadyResult }) => void) => {
      mocks.listener = listener;
      return () => {};
    },
  }),
}));
vi.mock("@/platform/ipc", async (original) => {
  const module = await original<typeof import("@/platform/ipc")>();
  return { ...module, commands: { ...module.commands, windowOpenEditor: mocks.open } };
});

it("rejects at once with a window's error reported before it read its launch", async () => {
  mocks.open.mockResolvedValue({ status: "ok", data: null });
  const shown = openLightweightEditor({ path: "/p/a.txt" }, null);
  await vi.waitFor(() => expect(mocks.listener).toBeDefined());
  mocks.listener!({ payload: { label: "editor-main-1", path: "", ok: false, error: "Missing editor request" } });
  await expect(shown).rejects.toThrow("Missing editor request");
});

it("ignores a ready report of an earlier request for the same file", async () => {
  mocks.open.mockClear();
  mocks.open.mockResolvedValue({ status: "ok", data: null });
  const shown = openLightweightEditor({ path: "/p/link.txt" }, null);
  await vi.waitFor(() => expect(mocks.open).toHaveBeenCalled());
  const request = mocks.open.mock.calls[0]![0].request as string;
  // The window of a request that timed out reports late, under the same path.
  mocks.listener!({ payload: { label: "editor-main-1", path: "/p/link.txt", request: "earlier", ok: true, doc: 2 } });
  mocks.listener!({ payload: { label: "editor-main-2", path: "/p/link.txt", request, ok: true, doc: 1 } });
  await expect(shown).resolves.toMatchObject({ label: "editor-main-2", doc: 1 });
});
