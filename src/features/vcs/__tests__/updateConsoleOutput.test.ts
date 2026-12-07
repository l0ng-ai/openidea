/**
 * Issue #7433: Update Project in several working copies shows every update's output in the
 * console. A Tauri channel stops delivering once the command it was given to ends, so each
 * repository's command needs its own channel.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteOp } from "@/bindings";

/** As Tauri's Channel: the backend ends it with the command, and later lines never arrive. */
const { EndingChannel } = vi.hoisted(() => ({
  EndingChannel: class {
    ended = false;
    constructor(public onmessage: (line: string) => void = () => {}) {}
  },
}));
type EndingChannel = InstanceType<typeof EndingChannel>;

/** What svn prints for each working copy. */
const OUTPUT: Record<string, string[]> = {
  "/w/boot": ["Updating '.':", "U    src/a.ts", "Updated to revision 22537."],
  "/w/antd": ["Updating '.':", "A    lib/new.ts", "D    lib/old.ts", "Updated to revision 22537."],
  "/w/sapp": ["Updating '.':", "C    app/conflict.ts", "Updated to revision 22537."],
};

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: EndingChannel,
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsRemote: async (repo: string | null, _request: unknown, _op: RemoteOp, channel: EndingChannel) => {
        for (const line of OUTPUT[repo ?? ""] ?? []) if (!channel.ended) channel.onmessage(line);
        channel.ended = true;
        return { status: "ok", data: null };
      },
      vcsBranchInfo: async () => ({ status: "error", error: { kind: "invalid", message: "not Git" } }),
      vcsMergeBase: async () => ({ status: "error", error: { kind: "invalid", message: "not Git" } }),
      vcsFinishShelfBatch: async () => ({ status: "ok", data: null }),
      cancelRequest: async () => ({ status: "ok", data: null }),
    },
  };
});

import { provideNotificationService } from "@/workbench/contributions";
import { runRemoteRound, useVcsConsole } from "../ops";
import { useVcs } from "../store";

afterEach(() => useVcs.setState({ roots: [], root: null, kinds: {}, remoteBusy: null }));

describe("Update Project output in the console", () => {
  it("shows svn's output for every working copy, not only the first", async () => {
    provideNotificationService({ notify: () => {}, expire: () => {} });
    const roots = Object.keys(OUTPUT);
    useVcs.setState({ roots, root: "/w", kinds: Object.fromEntries(roots.map((r) => [r, "subversion"])) });
    const earlier = useVcsConsole.getState().lines.length;
    const op = { op: "updateProjectBranch", rebase: false } as const;
    await runRemoteRound(roots.map((repo) => ({ repo, op })));
    const lines = useVcsConsole
      .getState()
      .lines.slice(earlier)
      .map(({ text }) => text);
    expect(lines).toEqual([
      "svn update (boot)",
      ...OUTPUT["/w/boot"]!,
      "svn update (antd)",
      ...OUTPUT["/w/antd"]!,
      "svn update (sapp)",
      ...OUTPUT["/w/sapp"]!,
    ]);
  });
});
