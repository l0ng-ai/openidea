import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { executeAction } from "@/platform/actions";
import { registerDebugActions } from "../actions";
import { addExceptionClass, loadExceptionClasses, updateExceptionClass } from "../breakpoints/exceptionClasses";
import { addMethodBreakpoint, loadSpecialBreakpoints, updateSpecial } from "../breakpoints/special";
import { addBreakpoint, breakpointsOf, loadBreakpoints, updateBreakpoint } from "../breakpoints/store";

const ipc = vi.hoisted(() => {
  const ok = () => vi.fn(async () => ({ status: "ok", data: [] }));
  return {
    debugSetBreakpoints: ok(),
    debugReplaceBreakpoints: ok(),
    debugSetFunctionBreakpoints: ok(),
    debugSetDataBreakpoints: ok(),
    debugSetExceptionClassBreakpoints: ok(),
  };
});
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const path = "/p/Order.java";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  useProject.setState({ project: { root: "/p", trusted: true } } as never);
  loadBreakpoints("/p");
  loadSpecialBreakpoints("/p");
  loadExceptionClasses("/p");
});
afterEach(() => {
  vi.useRealTimers();
  useProject.setState({ project: null });
});

it("saves a description and a group without sending the breakpoints to the debugger again", async () => {
  const line = addBreakpoint(path, 3);
  const method = addMethodBreakpoint("a.Order#pay");
  const exception = addExceptionClass("a.Declined");
  await vi.runAllTimersAsync();
  vi.clearAllMocks();

  updateBreakpoint(path, line.id, { description: "refunds", group: "checkout" });
  updateSpecial(method.id, { description: "entry point", group: "checkout" });
  updateExceptionClass(exception.id, { description: "card only", group: "checkout" });
  await vi.runAllTimersAsync();
  for (const command of Object.values(ipc)) expect(command).not.toHaveBeenCalled();
  const stored = Array.from({ length: localStorage.length }, (_, i) =>
    localStorage.getItem(localStorage.key(i)!),
  ).join();
  for (const text of ["refunds", "entry point", "card only"]) expect(stored).toContain(text);

  updateBreakpoint(path, line.id, { condition: "total < 0" });
  updateSpecial(method.id, { condition: "total < 0" });
  updateExceptionClass(exception.id, { caught: false });
  await vi.runAllTimersAsync();
  expect(ipc.debugSetBreakpoints).toHaveBeenCalledOnce();
  expect(ipc.debugSetFunctionBreakpoints).toHaveBeenCalledOnce();
  expect(ipc.debugSetExceptionClassBreakpoints).toHaveBeenCalledOnce();
});

it("keeps the description and the group when an agent edits the breakpoint", async () => {
  addBreakpoint(path, 3, { description: "refunds", group: "checkout", condition: "total < 0" });
  setContext("projectOpen", true);
  const dispose = registerDebugActions();
  const run = async (line: number) => {
    const done = executeAction("debug.mcpSetBreakpoint", { path, breakpoint: { line, condition: "total == 0" } });
    await vi.runAllTimersAsync();
    await done;
  };
  await run(4);
  await run(9);
  dispose();
  clearContext("projectOpen");
  expect(breakpointsOf(path)).toEqual([
    expect.objectContaining({ line: 3, condition: "total == 0", description: "refunds", group: "checkout" }),
    expect.objectContaining({ line: 8, condition: "total == 0" }),
  ]);
  expect(breakpointsOf(path)[1]!.description).toBeUndefined();
});
