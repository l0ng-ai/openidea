import { loadMergeOptions } from "../mergeOptions";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { allActions, executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { resolveMenuItems } from "@/ui/Menu";
import {
  clearFocusedMergeEditor,
  refreshMergeActions,
  registerMergeActions,
  setFocusedMergeEditor,
  type MergeActionHost,
} from "../mergeActions";

let dispose: () => void;
const host = (): MergeActionHost => ({
  enabled: () => true,
  run: vi.fn(),
  options: loadMergeOptions,
  autoApply: () => false,
  resolveImportConflicts: () => false,
});
beforeEach(() => {
  setFocusedMergeEditor(null);
  dispose = registerMergeActions();
});
afterEach(() => {
  setFocusedMergeEditor(null);
  dispose();
});

it("keeps merge commands registered and disabled outside a merge editor", async () => {
  const commands = allActions().filter((a) => a.id.startsWith("merge."));
  expect(commands.map((a) => a.id)).toEqual(
    expect.arrayContaining([
      "merge.acceptLeft",
      "merge.acceptRight",
      "merge.collapse",
      "merge.syncScroll",
      "merge.highlightLines",
      "merge.ignoreTrim",
    ]),
  );
  expect(commands.filter((a) => !a.hidden).every((a) => a.keywords?.includes("merge"))).toBe(true);
  expect(commands.every((a) => !isActionEnabled(a))).toBe(true);
  expect(await executeAction("merge.acceptYours")).toBe(false);
});

it("routes only to the focused editor and preserves it when another editor unmounts", async () => {
  const first = host();
  const second = host();
  setFocusedMergeEditor(first);
  await executeAction("merge.applyAll");
  expect(first.run).toHaveBeenCalledWith("applyAll", undefined);
  setFocusedMergeEditor(second);
  clearFocusedMergeEditor(first);
  await executeAction("merge.revert");
  expect(second.run).toHaveBeenCalledWith("revert", undefined);
  clearFocusedMergeEditor(second);
  expect(await executeAction("merge.revert")).toBe(false);
});

it("shares changing enablement and toggle state with action menus", async () => {
  let enabled = true;
  let checked = false;
  const editor = host();
  editor.enabled = () => enabled;
  editor.autoApply = () => checked;
  setFocusedMergeEditor(editor);
  const menu = () => resolveMenuItems([{ kind: "action", action: "merge.autoApply" }])[0]!;
  expect(menu()).toMatchObject({ disabled: false, checked: false });
  checked = true;
  expect(menu().checked).toBe(true);
  enabled = false;
  refreshMergeActions(editor);
  expect(menu().disabled).toBe(true);
  expect(isActionEnabled(getAction("merge.resolveSimple")!)).toBe(false);
  expect(await executeAction("merge.resolveSimple")).toBe(false);
  expect(editor.run).not.toHaveBeenCalled();
});

it("hides Resolve Conflicts in Import Statements from menus when unsupported and reflects toggle when supported", () => {
  let supported = false;
  let checked = false;
  const editor = host();
  editor.enabled = (id) => (id === "resolveImportConflicts" ? supported : true);
  editor.resolveImportConflicts = () => checked;
  setFocusedMergeEditor(editor);

  const settingsItems = () =>
    resolveMenuItems([
      { kind: "action", action: "merge.autoApply" },
      { kind: "action", action: "merge.resolveImportConflicts" },
    ]);
  expect(settingsItems().map((item) => ("label" in item ? item.label : ""))).toEqual([
    "Automatically Apply Non-Conflicting Changes",
  ]);

  supported = true;
  checked = true;
  refreshMergeActions(editor);
  const visible = settingsItems();
  expect(visible).toHaveLength(2);
  expect(visible[1]).toMatchObject({
    label: "Resolve Conflicts in Import Statements",
    checked: true,
    disabled: false,
  });
});
