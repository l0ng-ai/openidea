import { beforeEach, expect, it, vi } from "vitest";
import type { IdeEvent } from "@/bindings";
import * as actions from "@/platform/actions";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { watchMcpSignIns } from "./mcpSignInNotice";

const shell = vi.hoisted(() => ({ aux: false, listeners: new Map<string, (event: IdeEvent) => void>() }));

vi.mock("@/platform/auxWindow", async (original) => ({
  ...(await original<typeof import("@/platform/auxWindow")>()),
  auxiliaryWindow: () => (shell.aux ? { kind: "editor", parent: "main" } : null),
}));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  onIdeEvent: (type: string, listener: (event: IdeEvent) => void) => {
    shell.listeners.set(type, listener);
    return () => shell.listeners.delete(type);
  },
}));

const notify = vi.fn<NotificationService["notify"]>();

beforeEach(() => {
  shell.aux = false;
  shell.listeners.clear();
  notify.mockReset();
  provideNotificationService({ notify });
});

it("offers to sign in again on the server's page", () => {
  const execute = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
  const stop = watchMcpSignIns();
  shell.listeners.get("mcpSignInExpired")!({ type: "mcpSignInExpired", id: "user::linear", name: "linear" });
  expect(notify).toHaveBeenCalledOnce();
  const shown = notify.mock.calls[0]![0];
  expect(shown).toMatchObject({ level: "warning", title: "Sign-in to linear expired" });
  expect(execute).not.toHaveBeenCalled();
  shown.actions![0]!.run();
  expect(execute).toHaveBeenCalledWith("file.settings", "agents.mcp.servers#user::linear");
  stop();
  expect(shell.listeners.size).toBe(0);
});

it("is left to the project window", () => {
  shell.aux = true;
  watchMcpSignIns();
  expect(shell.listeners.size).toBe(0);
});
