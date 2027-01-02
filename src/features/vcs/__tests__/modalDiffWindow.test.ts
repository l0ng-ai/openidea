import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Settings } from "@/bindings";
import { getAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { provideEditorService } from "@/workbench/contributions";
import { clipboardDiffData, registerCompareActions } from "../compare";
import { openVcsDiff } from "../diffInput";
import { showChangesDiff, type LogChange } from "../logChanges";

const front = vi.hoisted(() => ({ diff: vi.fn(), merge: vi.fn() }));
vi.mock("../diffDialog", () => ({ openDiffDialog: front.diff, openMergeDiffDialog: front.merge }));
const separate = vi.hoisted(() => vi.fn());
vi.mock("../DiffWindow", () => ({ showDiffWindow: separate }));
// The desktop shell: the modal interface's diffs go to the diff window there.
vi.mock("@/platform/ipc", async (orig) => ({ ...(await orig<object>()), isTauri: () => true }));

/** Editor tabs the diffs open in (openDiff → the editor service). */
const openInput = vi.fn(async () => undefined);
provideEditorService({ openInput } as never);
/** Settings › Version Control › Commit: "Use non-modal commit interface" unticked. */
const modal = (on: boolean) =>
  useProject.setState({ settings: on ? ({ vcs: { commit: { nonModal: false } } } as Settings) : null });

let unregister: () => void;
beforeAll(() => (unregister = registerCompareActions()));
afterAll(() => unregister());
beforeEach(() => {
  modal(false);
  front.diff.mockClear();
  separate.mockReset();
  openInput.mockClear();
});

const texts = { path: "/p/a.ts", left: { text: "a", label: "Expected" }, right: { text: "b", label: "Actual" } };
const merge = {
  path: "a.ts",
  repo: "/p",
  oldPath: null,
  kind: "modified",
  before: "p1",
  after: "m",
  statsFrom: "p1",
  statsTo: "m",
  mergeParents: [
    { rev: "p1", path: "a.ts" },
    { rev: "p2", path: "a.ts" },
  ],
  diff: { path: "/p/a.ts", left: { type: "rev", rev: "p1" }, right: { type: "rev", rev: "m" } },
} as LogChange;

it("opens Compare actions in the diff window under the modal interface", async () => {
  modal(true);
  separate.mockResolvedValueOnce(true);
  await getAction("diff.compareTexts")!.run({ arg: texts, ctx: {} });
  expect(separate).toHaveBeenCalledWith(expect.objectContaining({ path: "/p/a.ts" }), expect.any(Function));
  expect(front.diff).not.toHaveBeenCalled();
  expect(openInput).not.toHaveBeenCalled();
});

it.each([false, true])("keeps the live clipboard comparison in the project dialog (modal %s)", async (on) => {
  useProject.setState({ settings: { vcs: { diffAsEditorTab: false, commit: { nonModal: !on } } } as Settings });
  const data = clipboardDiffData("/p/a.ts", "new", { document: "a b c", from: 2, to: 3 });
  await openVcsDiff(data);
  expect(front.diff).toHaveBeenCalledWith(data);
  expect(separate).not.toHaveBeenCalled();
});

it("falls back to the front diff dialog when the diff window can't open", async () => {
  modal(true);
  separate.mockResolvedValueOnce(false);
  await getAction("diff.compareTexts")!.run({ arg: texts, ctx: {} });
  expect(front.diff).toHaveBeenCalledWith(expect.objectContaining({ path: "/p/a.ts" }));
  expect(openInput).not.toHaveBeenCalled();
});

it("keeps Compare actions in editor tabs with the non-modal interface", async () => {
  await getAction("diff.compareTexts")!.run({ arg: texts, ctx: {} });
  expect(openInput).toHaveBeenCalledTimes(1);
  expect(front.diff).not.toHaveBeenCalled();
});

it("opens a merge commit's file in the front window under the modal interface", async () => {
  modal(true);
  await showChangesDiff([merge]);
  expect(front.merge).toHaveBeenCalledWith(expect.objectContaining({ kind: "git-merge-diff" }));
  expect(openInput).not.toHaveBeenCalled();
});

it("keeps a merge commit's file in an editor tab with the non-modal interface, and previews too", async () => {
  await showChangesDiff([merge]);
  // The preview tab: looking through a commit's files reuses one tab.
  expect(openInput).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "git-merge-diff" }), {
    preview: true,
    focus: true,
  });
  modal(true);
  await showChangesDiff([merge], true);
  expect(front.merge).not.toHaveBeenCalled();
});

it("opens a commit's file diff in the preview tab with the non-modal interface", async () => {
  const file = { ...merge, mergeParents: undefined } as LogChange;
  await showChangesDiff([file]);
  expect(openInput).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "diff" }), { preview: true, focus: true });
});

it("opens diffs in a separate window when Open diff as editor tab is off", async () => {
  useProject.setState({ settings: { vcs: { diffAsEditorTab: false } } as Settings });
  await getAction("diff.compareTexts")!.run({ arg: texts, ctx: {} });
  expect(separate).toHaveBeenCalledWith(expect.objectContaining({ path: "/p/a.ts" }), expect.any(Function));
  expect(openInput).not.toHaveBeenCalled();
  // The modal commit interface uses the diff window too.
  useProject.setState({ settings: { vcs: { diffAsEditorTab: false, commit: { nonModal: false } } } as Settings });
  separate.mockResolvedValueOnce(true);
  await getAction("diff.compareTexts")!.run({ arg: texts, ctx: {} });
  expect(separate).toHaveBeenCalledTimes(2);
  expect(front.diff).not.toHaveBeenCalled();
});
