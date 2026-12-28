// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { remoteLocation } from "@/platform/remote";

const open = vi.hoisted(() => vi.fn(async (_options: { defaultPath?: string }) => null));
vi.mock("@/platform/dialog", () => ({ open }));
vi.mock("@/workbench/projectIcon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/projectIcon")>()),
  canChangeProjectIcon: () => true,
}));

import { projectAppearanceMenu } from "./RecentList";

const previous = usePlatform.getState().os;
beforeEach(() => open.mockClear());
afterEach(() => usePlatform.setState({ os: previous }));

it.each([
  ["macos", "/w/acme", "/w/acme"],
  ["windows", "C:/w/acme", "C:\\w\\acme"],
  [
    "windows",
    remoteLocation({ kind: "wsl", distro: "Ubuntu-24.04" }, "/home/me/acme"),
    "\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\acme",
  ],
  ["windows", "ssh://me@devbox/srv/acme", undefined],
] as const)("Change Project Icon… on %s starts in the project's folder: %s", (os, path, folder) => {
  usePlatform.setState({ os });
  for (const item of projectAppearanceMenu({ path, name: "acme" }))
    if ("id" in item && item.id === "icon") item.run?.();
  expect(open).toHaveBeenCalledOnce();
  expect(open.mock.calls[0]![0].defaultPath).toBe(folder);
});
