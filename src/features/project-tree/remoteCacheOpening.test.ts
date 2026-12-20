import { afterEach, expect, it, vi } from "vitest";
import type { ProjectInfo } from "@/bindings";
import { useProject } from "@/platform/project";
import { remoteLocation } from "@/platform/remote";
import { queueOpen, startRemoteTreeCache, useOpeningCache } from "./remoteCache";

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: async () => null,
}));

vi.mock("@/bindings", async (importOriginal) => {
  const bindings = await importOriginal<typeof import("@/bindings")>();
  return { ...bindings, commands: { ...bindings.commands, remoteTreeCacheRead: async () => null } };
});

afterEach(() => useProject.setState({ project: null, openingPath: null }));

it("forgets a file queued in the preview when the opening fails over an open project", () => {
  const stop = startRemoteTreeCache();
  try {
    useProject.setState({ project: { root: "/local/x" } as ProjectInfo });
    useProject.setState({ openingPath: remoteLocation({ kind: "wsl", distro: "a" }, "/home/u/app") });
    queueOpen("/home/u/app/src/a.rs");
    // The connection failed: the old project stays and the opening ends.
    useProject.setState({ openingPath: null });
    expect(useOpeningCache.getState()).toMatchObject({ location: null, cache: null, queuedOpen: null });
  } finally {
    stop();
  }
});
