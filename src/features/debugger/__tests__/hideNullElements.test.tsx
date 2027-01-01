import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const ipc = vi.hoisted(() => ({ debugVariables: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

import type { DebugSessionId, Settings, Variable } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { focusedDebugView } from "../ui/focusedView";
import { VariablesView, type VarRoot } from "../ui/VariablesView";

const variable = (name: string, value: string, typeName: string, variablesReference = 0): Variable => ({
  name,
  value,
  typeName,
  variablesReference,
  evaluateName: name,
});
const array = (reference: number): VarRoot => ({
  key: "orders",
  kind: "var",
  variable: variable("orders", "Order[4]@7", "Order[]", reference),
  container: 100,
});
const nulls = (count: number) => Array.from({ length: count }, (_, i) => variable(`${i}`, "null", "Order"));

const children: Record<number, Variable[]> = {};
const view = (reference: number, generation = 0) => (
  <VariablesView
    roots={[array(reference)]}
    session={1 as DebugSessionId}
    generation={generation}
    changes={{ epoch: generation, scope: "main" }}
    defaultExpanded={["orders"]}
    aria-label="Variables"
  />
);
const rows = () =>
  within(screen.getByRole("tree"))
    .getAllByRole("treeitem")
    .slice(1)
    .map((row) => row.textContent!.split("=")[0]);
const hideNulls = (hideNullElements: boolean) =>
  act(() => useProject.setState({ settings: { debugger: { hideNullElements } } as Settings }));

beforeEach(() => {
  children[1] = [...nulls(2), variable("2", "Order@9", "Order", 5), variable("3", "null", "Order")];
  children[2] = nulls(3);
  ipc.debugVariables.mockImplementation((_s: DebugSessionId, ref: number) =>
    Promise.resolve({ status: "ok", data: children[ref] ?? [] }),
  );
});

afterEach(() => {
  cleanup();
  useProject.setState({ settings: null });
  vi.clearAllMocks();
});

it("shows null elements by default, and hides them as soon as the setting is on", async () => {
  render(view(1));
  await waitFor(() => expect(rows()).toEqual(["0", "1", "2", "3"]));
  hideNulls(true);
  expect(rows()).toEqual(["2", "Null elements are hidden"]);
  hideNulls(false);
  expect(rows()).toEqual(["0", "1", "2", "3"]);
  expect(ipc.debugVariables).toHaveBeenCalledTimes(1);
});

it("shows an element once it gets a value, marked as changed", async () => {
  hideNulls(true);
  const { rerender } = render(view(2));
  await waitFor(() => expect(rows()).toEqual(["Null elements are hidden"]));
  children[3] = [variable("0", "null", "Order"), variable("1", "Order@12", "Order", 6), variable("2", "null", "Order")];
  rerender(view(3, 1));
  await waitFor(() => expect(rows()).toEqual(["1", "Null elements are hidden"]));
  expect(screen.getAllByRole("treeitem")[1]!.innerHTML).toMatch(/changed/i);
});

it("offers no command on the selected element once it is hidden", async () => {
  const { rerender } = render(view(1));
  hideNulls(true);
  await waitFor(() => expect(rows()).toEqual(["2", "Null elements are hidden"]));
  const selected = screen.getAllByRole("treeitem")[1]!;
  fireEvent.mouseDown(selected, { button: 0 });
  fireEvent.focusIn(selected);
  expect(focusedDebugView()!.evaluateSeed!()).toBe("2");
  rerender(view(2, 1));
  await waitFor(() => expect(rows()).toEqual(["Null elements are hidden"]));
  expect(focusedDebugView()!.evaluateSeed!()).toBeUndefined();
});

it("ends the edit of an element that becomes null", async () => {
  hideNulls(true);
  const { rerender } = render(view(1));
  await waitFor(() => expect(rows()).toEqual(["2", "Null elements are hidden"]));
  const selected = screen.getAllByRole("treeitem")[1]!;
  fireEvent.mouseDown(selected, { button: 0 });
  fireEvent.focusIn(selected);
  act(() => focusedDebugView()!.setValue!());
  await screen.findByRole("textbox", { name: "New value of 2" });
  rerender(view(2, 1));
  await waitFor(() => expect(rows()).toEqual(["Null elements are hidden"]));
  rerender(view(1, 2));
  await waitFor(() => expect(rows()).toEqual(["2", "Null elements are hidden"]));
  expect(screen.queryByRole("textbox")).toBeNull();
});
