import { expect, it } from "vitest";
import { savedDraft } from "./store";

it("runs tasks in the local checkout unless the user picked a worktree", () => {
  expect(savedDraft({}).isolation).toBe("local");
  // Saved before the choice was recorded: `worktree` was only the old default.
  expect(savedDraft({ provider: "codex", isolation: "worktree" })).toMatchObject({
    provider: "codex",
    isolation: "local",
  });
  expect(savedDraft({ isolation: "worktree", isolationChosen: true }).isolation).toBe("worktree");
  expect(savedDraft({ isolation: "local", isolationChosen: true }).isolation).toBe("local");
});

it("keeps a model comparison in worktrees across a reload", () => {
  const targets = [
    { id: "a", provider: "claude", config: {} },
    { id: "b", provider: "codex", config: {} },
  ];
  expect(savedDraft({ isolation: "worktree", compareTargets: targets }).isolation).toBe("worktree");
  expect(savedDraft({ isolation: "local", compareTargets: targets, compareIsolationChosen: true }).isolation).toBe(
    "local",
  );
  expect(savedDraft({ isolation: "worktree", compareTargets: targets.slice(0, 1) }).isolation).toBe("local");
});
