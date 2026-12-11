import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ openInput: vi.fn(), dialog: vi.fn() }));
vi.mock("@/platform/workflowSettings", () => ({
  // Diffs as editor tabs, the commit dialog non-modal: a VCS diff opens as a tab.
  workflowSettings: () => ({ vcs: { diffAsEditorTab: true, commit: { nonModal: true } } }),
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openInput: mocks.openInput }),
}));
vi.mock("../diffDialog", () => ({ openDiffDialog: mocks.dialog }));
const { openDiffOverEditor, openVcsDiff } = await import("../diffInput");

const data = {
  path: "/p/a.ts",
  left: { type: "text" as const, text: "a", label: "Yours" },
  right: { type: "text" as const, text: "b", label: "Result" },
};

beforeEach(() => vi.clearAllMocks());

it("shows a merge comparison over the merge tool, not as a tab that replaces it (#9032)", async () => {
  // Precondition: with these settings a VCS diff opens as an editor tab.
  await openVcsDiff(data);
  expect(mocks.openInput).toHaveBeenCalledOnce();
  vi.clearAllMocks();

  await openDiffOverEditor(data);
  expect(mocks.openInput).not.toHaveBeenCalled();
  expect(mocks.dialog).toHaveBeenCalledWith(data);
});
