import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function freshCommitStore() {
  vi.resetModules();
  return (await import("../commitStore")).useCommit.getState();
}

describe("Commit tool window grouping defaults", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("groups changes by directory by default, as IntelliJ's changes tree does", async () => {
    expect((await freshCommitStore()).groupByDir).toBe(true);
  });

  it("keeps a Directory choice the user already stored", async () => {
    localStorage.setItem("openidea.vcs.groupByDir", "false");
    expect((await freshCommitStore()).groupByDir).toBe(false);
    localStorage.setItem("openidea.vcs.groupByDir", "true");
    expect((await freshCommitStore()).groupByDir).toBe(true);
  });
});
