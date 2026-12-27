import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { TodoItem } from "@/platform/todo";
import { setContext } from "@/platform/context";
import { createElement } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { resolveMenuItems } from "@/ui";
import { TodoView, todoContextMenuItems } from "./TodoView";
import { useTodoLead } from "./todoViewState";
import { useTodos } from "./store";

const { writeClipboardText } = vi.hoisted(() => ({ writeClipboardText: vi.fn(async (_text: string) => undefined) }));
vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/clipboard")>()),
  writeClipboardText,
}));

let dispose: (() => void) | undefined;
beforeAll(async () => {
  setContext("projectOpen", true);
  const { activate } = await import("./index");
  dispose = activate();
});
afterAll(() => {
  dispose?.();
  setContext("projectOpen", false);
  useTodoLead.setState({ lead: null });
});
beforeEach(() => {
  writeClipboardText.mockClear();
  useTodoLead.setState({ lead: null });
});

const item: TodoItem = { path: "P:/src/a.ts", line: 4, col: 2, keyword: "TODO", text: "TODO: fix the parser" };
const lead = { kind: "item" as const, key: "a", item };

it("copies a TODO item passed by the header menu", async () => {
  const { executeAction } = await import("@/platform/actions");
  await executeAction("todo.copyText", item);
  expect(writeClipboardText).toHaveBeenLastCalledWith("TODO: fix the parser");
  await executeAction("todo.copyLocation", item);
  expect(writeClipboardText).toHaveBeenLastCalledWith("P:/src/a.ts:5");
});

it("copies the selected TODO with no explicit argument", async () => {
  useTodoLead.setState({ lead });
  const { executeActionFrom } = await import("@/platform/actions");
  expect(await executeActionFrom("search", "todo.copyText")).toBe(true);
  expect(writeClipboardText).toHaveBeenLastCalledWith("TODO: fix the parser");
  expect(await executeActionFrom("keyboard", "todo.copyLocation")).toBe(true);
  expect(writeClipboardText).toHaveBeenLastCalledWith("P:/src/a.ts:5");
});

it("disables the actions without a selected TODO and rejects explicit invalid arguments", async () => {
  const { executeAction, getAction, isActionEnabled } = await import("@/platform/actions");
  const ids = ["todo.copyText", "todo.copyLocation"];
  expect(
    await Promise.all(
      ids.map(async (id) => {
        const action = getAction(id)!;
        expect(action).toMatchObject({ hidden: true, keymap: true });
        expect(isActionEnabled(action)).toBe(false);
        return executeAction(id);
      }),
    ),
  ).toEqual([false, false]);
  expect(writeClipboardText).not.toHaveBeenCalled();

  useTodoLead.setState({ lead });
  expect(await executeAction("todo.copyText", "not a TODO")).toBe(false);
  expect(writeClipboardText).not.toHaveBeenCalled();
});

it("offers Jump to Source + both copy actions on a TODO row's context menu", () => {
  const activate = vi.fn();
  const rows = resolveMenuItems(todoContextMenuItems(lead, activate));
  expect(rows.map((r) => (r.kind === "separator" ? "-" : r.label))).toEqual([
    "Jump to Source",
    "-",
    "Copy",
    "Copy Location",
  ]);
  rows[0]!.run!();
  expect(activate).toHaveBeenCalledWith(item, true);
  rows[2]!.run!();
  expect(writeClipboardText).toHaveBeenLastCalledWith("TODO: fix the parser");
  rows[3]!.run!();
  expect(writeClipboardText).toHaveBeenLastCalledWith("P:/src/a.ts:5");
});

it("offers only Jump to Source on a file group row", () => {
  const node = { kind: "file" as const, key: "a.ts", group: { path: item.path, items: [item] } };
  const rows = resolveMenuItems(todoContextMenuItems(node, vi.fn()));
  expect(rows.map((r) => (r.kind === "separator" ? "-" : r.label))).toEqual(["Jump to Source"]);
});

it("copies the selected row's text on Cmd/Ctrl+C", async () => {
  act(() => useTodos.setState({ scannedOnce: true, scanned: new Map([[item.path, [item]]]) }));
  render(createElement(TodoView));
  const tree = screen.getByRole("tree", { name: "TODO items" });
  // On the project tab no row is preselected, so select one first to populate the lead.
  fireEvent.mouseDown(screen.getByText(": fix the parser").closest("[role=treeitem]")!);
  fireEvent.copy(tree);
  await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith("TODO: fix the parser"));
});
