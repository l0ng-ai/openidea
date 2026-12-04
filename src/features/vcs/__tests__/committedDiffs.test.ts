import { afterEach, expect, it, vi } from "vitest";
import { provideEditorService, type EditorService, type OpenEditorTab } from "@/workbench/contributions";
import { closeCommittedDiffs } from "../committedDiffs";
import { diffInput, type DiffData } from "../diffInput";

const status = vi.hoisted(() => new Map<string, object>());
vi.mock("../store", async (actual) => ({
  ...(await actual<typeof import("../store")>()),
  refreshPathsNow: vi.fn(async () => {}),
  statusOf: (path: string) => status.get(path),
}));

afterEach(() => {
  status.clear();
  provideEditorService(undefined);
});

const tab = (data: DiffData, pinned = false): OpenEditorTab => ({
  input: diffInput(data),
  title: "",
  icon: "",
  lastActive: 0,
  pinned,
});

function editorWith(tabs: OpenEditorTab[]) {
  const closeInput = vi.fn(async (_key: string) => true);
  provideEditorService({ openTabs: () => tabs, closeInput } as unknown as EditorService);
  return closeInput;
}

it("closes the local changes diffs of committed files with nothing left to commit", async () => {
  const committed = tab({ path: "/p/a.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } });
  const staged = tab({ path: "/p/b.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "rev", rev: ":0" } });
  const added = tab({
    path: "/p/new.ts",
    left: { type: "text", text: "", label: "(does not exist)", absent: true },
    right: { type: "worktree" },
  });
  const partly = tab({ path: "/p/c.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } });
  status.set("/p/c.ts", { path: "/p/c.ts" });
  const notCommitted = tab({ path: "/p/d.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } });
  const pinned = tab({ path: "/p/e.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } }, true);
  const fromLog = tab({ path: "/p/a.ts", left: { type: "rev", rev: "abc123" }, right: { type: "rev", rev: "def456" } });
  const branch = tab({ path: "/p/a.ts", left: { type: "rev", rev: "main" }, right: { type: "worktree" } });
  const closeInput = editorWith([committed, staged, added, partly, notCommitted, pinned, fromLog, branch]);

  await closeCommittedDiffs(["/p/a.ts", "/p/b.ts", "/p/new.ts", "/p/c.ts", "/p/e.ts"]);

  expect(closeInput.mock.calls.map(([key]) => key)).toEqual([committed.input.key, staged.input.key, added.input.key]);
});

it("leaves other editor tabs alone", async () => {
  const file: OpenEditorTab = {
    input: { kind: "file", key: "file:/p/a.ts", path: "/p/a.ts" },
    title: "",
    icon: "",
    lastActive: 0,
  };
  const closeInput = editorWith([file]);
  await closeCommittedDiffs(["/p/a.ts"]);
  expect(closeInput).not.toHaveBeenCalled();
});
