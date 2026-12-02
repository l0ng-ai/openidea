import { afterEach, describe, expect, it, vi } from "vitest";

const finished = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    call: async (p: Promise<{ status: string; data?: unknown; error?: unknown }>) => {
      const r = await p;
      if (r.status === "error") throw r.error;
      return r.data;
    },
    commands: {
      ...real.commands,
      vcsFinishShelfBatch: (batch: string, roots: (string | null)[]) => {
        finished(batch, roots);
        return Promise.resolve({ status: "ok" as const, data: null });
      },
    },
  };
});

import { startShelfBatch } from "../ops";
import { useVcs } from "../store";

afterEach(() => {
  finished.mockReset();
  useVcs.setState({ roots: [], kinds: {}, repo: null });
});

// Issue #7433: Update Project of two working copies reported "… is not a git repository of the
// project" for each when it restored the shelved changes.
describe("shelving around an update", () => {
  it("is Git's: working copies of another system are neither shelved nor restored", async () => {
    useVcs.setState({
      roots: ["/p/boot", "/p/antd"],
      kinds: { "/p/boot": "subversion", "/p/antd": "subversion" },
      repo: "/p/boot",
    });
    const batch = startShelfBatch(["/p/boot", "/p/antd"]);
    expect(batch.id).toBeNull();
    expect(await batch.finish()).toBeNull();
    expect(finished).not.toHaveBeenCalled();
  });

  it("restores only the Git repositories of a mixed project", async () => {
    useVcs.setState({
      roots: ["/p/app", "/p/lib", "/p/wc"],
      kinds: { "/p/app": "git", "/p/lib": "git", "/p/wc": "subversion" },
      repo: "/p/wc",
    });
    const batch = startShelfBatch(["/p/app", "/p/lib", "/p/wc"]);
    expect(batch.id).not.toBeNull();
    await batch.finish();
    expect(finished).toHaveBeenCalledWith(batch.id, ["/p/app", "/p/lib"]);
  });
});
