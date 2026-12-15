import { afterAll, beforeAll, expect, it, vi } from "vitest";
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
});

const item: TodoItem = { path: "P:/src/a.ts", line: 4, col: 2, keyword: "TODO", text: "TODO: fix the parser" };

it("copies a TODO item's text and location as Find Action commands", async () => {
  const { executeAction } = await import("@/platform/actions");
  await executeAction("todo.copyText", item);
  expect(writeClipboardText).toHaveBeenLastCalledWith("TODO: fix the parser");
  await executeAction("todo.copyLocation", item);
  expect(writeClipboardText).toHaveBeenLastCalledWith("P:/src/a.ts:5");
});

it("offers copy actions for the selected TODO node in the tool window menu", () => {
  useTodoLead.setState({ lead: { kind: "item", key: "a", item } });
  const { result } = renderHook(() => useTodoHeaderMenu());
  const copyText = result.current.find((i) => "action" in i && i.action === "todo.copyText");
  const copyLocation = result.current.find((i) => "action" in i && i.action === "todo.copyLocation");
  expect(copyText).toMatchObject({ arg: item });
  expect(copyLocation).toMatchObject({ arg: item });
  useTodoLead.setState({ lead: null });
});
