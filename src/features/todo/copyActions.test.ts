import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { TodoItem } from "@/platform/todo";
import { setContext } from "@/platform/context";
import { renderHook } from "@testing-library/react";
import { useTodoHeaderMenu, useTodoLead } from "./TodoView";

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

it("offers copy actions for the selected TODO node in the tool window menu", () => {
  useTodoLead.setState({ lead });
  const { result } = renderHook(() => useTodoHeaderMenu());
  const copyText = result.current.find((i) => "action" in i && i.action === "todo.copyText");
  const copyLocation = result.current.find((i) => "action" in i && i.action === "todo.copyLocation");
  expect(copyText).toMatchObject({ arg: item });
  expect(copyLocation).toMatchObject({ arg: item });
});
