import { expect, it, vi } from "vitest";

type Output = { onmessage: (text: string) => void };
const vcsCommit = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    constructor(readonly onmessage: (text: string) => void) {}
  },
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (p: Promise<unknown>) => p,
    commands: { ...real.commands, vcsCommit },
  };
});

import { commitWithRequest } from "../changeOps";
import { useVcsConsole } from "../ops";

it("shows what the hooks of a successful commit printed in the Git console", async () => {
  vcsCommit.mockImplementation(async (...args: unknown[]) => {
    (args[4] as Output).onmessage("checking\n\x1b[32mdone");
    return "abc";
  });
  expect(await commitWithRequest("/p", "Change", { amend: false, signOff: false, author: null, runHooks: true })).toBe(
    "abc",
  );
  expect(useVcsConsole.getState().lines).toMatchObject([
    { kind: "out", text: "checking" },
    { kind: "out", text: "done", spans: [{ text: "done" }] },
  ]);
});
