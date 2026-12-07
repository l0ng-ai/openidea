import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    call: vi.fn(async (r: Promise<unknown>) => r),
    commands: { ...actual.commands, vcsLogUsers: vi.fn() },
  };
});

import { commands } from "@/platform/ipc";
import { fetchLogUsers, knownLogUsers, resetLogUsers } from "../log/logUsers";

const users = vi.mocked(commands.vcsLogUsers);

afterEach(() => {
  resetLogUsers();
  users.mockReset();
});

describe("Log User filter authors", () => {
  it("knows nothing before the first list and reuses a running fetch", async () => {
    let resolve!: (v: string[]) => void;
    users.mockReturnValue(new Promise((r) => (resolve = r)) as never);
    expect(knownLogUsers("/repo")).toEqual([]);
    const a = fetchLogUsers("/repo");
    const b = fetchLogUsers("/repo");
    expect(users).toHaveBeenCalledTimes(1);
    resolve(["Ann <a@x>"]);
    expect(await a).toEqual(["Ann <a@x>"]);
    expect(await b).toEqual(["Ann <a@x>"]);
    expect(knownLogUsers("/repo")).toEqual(["Ann <a@x>"]);
  });

  it("answers from the known list while it is recent and fetches again later", async () => {
    users.mockResolvedValueOnce(["Ann <a@x>"] as never).mockResolvedValueOnce(["Ann <a@x>", "Bob <b@x>"] as never);
    await fetchLogUsers("/repo");
    expect(await fetchLogUsers("/repo", Date.now() + 60_000)).toEqual(["Ann <a@x>"]);
    expect(users).toHaveBeenCalledTimes(1);
    expect(await fetchLogUsers("/repo", Date.now() + 10 * 60_000)).toEqual(["Ann <a@x>", "Bob <b@x>"]);
    expect(users).toHaveBeenCalledTimes(2);
  });

  it("keeps the known list when a fetch fails", async () => {
    users.mockResolvedValueOnce(["Ann <a@x>"] as never).mockRejectedValueOnce(new Error("git failed") as never);
    await fetchLogUsers("/repo");
    expect(await fetchLogUsers("/repo", Date.now() + 10 * 60_000)).toEqual(["Ann <a@x>"]);
    expect(knownLogUsers("/other")).toEqual([]);
  });
});
