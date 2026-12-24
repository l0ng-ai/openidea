import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const ipc = vi.hoisted(() => ({ debugVariables: vi.fn(), debugResolveVariable: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

import type { DebugSessionId, Variable } from "@/platform/ipc";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import { canPinField, isPinnedField, loadPinnedFields, togglePinnedField, usePinnedFields } from "../pinnedFields";
import { focusedDebugView } from "../ui/focusedView";
import { VariablesView, type VarRoot } from "../ui/VariablesView";

const variable = (name: string, typeName: string | null, variablesReference = 0, lazy = false): Variable => ({
  name,
  value: "1",
  typeName,
  variablesReference,
  evaluateName: name,
  lazy,
});

/** Children by reference: two orders with the same fields, an invoice with a field of the same name, a list. */
const CHILDREN: Record<number, Variable[]> = {
  1: [variable("id", "int"), variable("lines", "List", 5), variable("status", "String")],
  2: [variable("id", "int"), variable("lines", "List", 5), variable("status", "String")],
  3: [variable("id", "int"), variable("status", "String")],
  5: [variable("0", "Line"), variable("[1]", "Line"), variable("size", "int"), variable("Static members", null)],
};
const local = (name: string, typeName: string | null, reference: number): VarRoot => ({
  key: name,
  kind: "var",
  variable: variable(name, typeName, reference),
  container: 100,
});
const ROOTS = [local("first", "Order", 1), local("second", "Order", 2), local("invoice", "Invoice", 3)];

const view = (roots: VarRoot[], generation = 0) => (
  <VariablesView
    roots={roots}
    session={1 as DebugSessionId}
    generation={generation}
    defaultExpanded={roots.map((r) => r.key)}
    aria-label="Variables"
  />
);
const names = () =>
  within(screen.getByRole("tree"))
    .getAllByRole("treeitem")
    .map((row) => row.textContent!.split("=")[0]);
const row = (index: number) => within(screen.getByRole("tree")).getAllByRole("treeitem")[index]!;
const menu = (index: number) => {
  fireEvent.contextMenu(row(index));
  const items = useContextMenuStore.getState().menu?.items ?? [];
  act(() => hideContextMenu());
  return items.flatMap((i) => ("label" in i ? [i] : []));
};
const labels = (index: number) => menu(index).map((i) => i.label);
const choose = (index: number, label: string) =>
  act(() => void (menu(index).find((i) => i.label === label) as { run: () => void }).run());

beforeEach(() => {
  localStorage.clear();
  loadPinnedFields("/p");
  ipc.debugVariables.mockImplementation((_s: DebugSessionId, ref: number) =>
    Promise.resolve({ status: "ok", data: CHILDREN[ref] ?? [] }),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const UNPINNED = ["first", "id", "lines", "status", "second", "id", "lines", "status", "invoice", "id", "status"];

describe("Pin to Top", () => {
  it("lists the field first in every object of the type, without loading again, until it is unpinned", async () => {
    render(view(ROOTS));
    await waitFor(() => expect(names()).toEqual(UNPINNED));
    choose(3, "Pin to Top");
    expect(names()).toEqual([
      "first",
      "status",
      "id",
      "lines",
      "second",
      "status",
      "id",
      "lines",
      "invoice",
      "id",
      "status",
    ]);
    expect(labels(1)).toContain("Unpin");
    expect(labels(5)).toContain("Unpin");
    expect(labels(10)).toContain("Pin to Top");
    choose(5, "Unpin");
    expect(names()).toEqual(UNPINNED);
    expect(ipc.debugVariables).toHaveBeenCalledTimes(3);
  });

  it("keeps the object's order among several pinned fields, and the pins at the next stop", async () => {
    const { rerender } = render(view(ROOTS.slice(0, 1)));
    await waitFor(() => expect(names()).toHaveLength(4));
    choose(3, "Pin to Top");
    choose(3, "Pin to Top");
    expect(names()).toEqual(["first", "lines", "status", "id"]);
    rerender(view(ROOTS.slice(0, 1), 1));
    await waitFor(() => expect(names()).toEqual(["first", "lines", "status", "id"]));
  });

  it("isn't offered for locals, elements, group rows or fields of an untyped object", async () => {
    render(view([local("list", "List", 5), local("anonymous", null, 3)]));
    await waitFor(() => expect(names()).toHaveLength(8));
    expect(names()).toEqual(["list", "0", "[1]", "size", "Static members", "anonymous", "id", "status"]);
    expect(names().map((_, i) => labels(i).includes("Pin to Top"))).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("keeps a lazy field pinned once its value is computed", async () => {
    CHILDREN[7] = [variable("id", "int"), variable("total", "Money", 8, true)];
    ipc.debugResolveVariable.mockResolvedValue({ status: "ok", data: variable("total", "Money", 9) });
    render(view([local("cart", "Cart", 7)]));
    await waitFor(() => expect(names()).toHaveLength(3));
    choose(2, "Pin to Top");
    expect(names()).toEqual(["cart", "total", "id"]);
    fireEvent.click(screen.getByRole("button", { name: "Compute the value" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Compute the value" })).toBeNull());
    expect(names()).toEqual(["cart", "total", "id"]);
    expect(labels(1)).toContain("Unpin");
  });

  it("toggles the selected field from the focused view, and does nothing on a local or while editing", async () => {
    render(view(ROOTS.slice(0, 1)));
    await waitFor(() => expect(names()).toHaveLength(4));
    fireEvent.mouseDown(row(0), { button: 0 });
    fireEvent.focusIn(row(0));
    act(() => focusedDebugView()!.togglePin!());
    expect(usePinnedFields.getState().pins.size).toBe(0);
    fireEvent.mouseDown(row(3), { button: 0 });
    act(() => focusedDebugView()!.togglePin!());
    expect(names()).toEqual(["first", "status", "id", "lines"]);
    // The moved row stays selected.
    act(() => focusedDebugView()!.setValue!());
    await screen.findByRole("textbox", { name: "New value of status" });
    act(() => focusedDebugView()!.togglePin!());
    expect(usePinnedFields.getState().pins.size).toBe(1);
  });
});

describe("pinned field storage", () => {
  const field = { name: "id", typeName: "int", ownerType: "Order" };
  const pins = () => usePinnedFields.getState().pins.size;

  it("keeps the pins of each project apart", () => {
    togglePinnedField(field);
    loadPinnedFields("/other");
    expect(pins()).toBe(0);
    loadPinnedFields("/p");
    expect(pins()).toBe(1);
    togglePinnedField(field);
    loadPinnedFields("/p");
    expect(pins()).toBe(0);
  });

  it("starts empty from unreadable data", () => {
    for (const stored of ["{", "null", '{"a":1}', "[1,null]"]) {
      localStorage.setItem("openidea.debugger.pinnedFields:/p", stored);
      loadPinnedFields("/p");
      expect(pins()).toBe(0);
    }
  });

  it("pins the field of a type however the type is reached, but not of its namesakes", () => {
    const of = (ownerType: string) => ({ ...field, ownerType });
    const pinned = (ownerType: string) => isPinnedField(usePinnedFields.getState().pins, of(ownerType));
    togglePinnedField(of("shop::Order"));
    for (const same of ["shop::Order *", "const shop::Order &", "&mut shop::Order"])
      expect(pinned(same), same).toBe(true);
    for (const other of ["Order", "crm::Order", "shop::OrderLine"]) expect(pinned(other), other).toBe(false);
    togglePinnedField(of("shop::Order *"));
    expect(pins()).toBe(0);
  });

  it("refuses types unrelated objects share, and map entries", () => {
    for (const shared of ["object", "Object", "dict", "array", "stdClass", "map[string]int", "[]int"])
      expect(canPinField({ ...field, ownerType: shared }), shared).toBe(false);
    for (const entry of ["'id'", '"id"', "0", "[id]"])
      expect(canPinField({ ...field, name: entry }), entry).toBe(false);
    togglePinnedField({ ...field, ownerType: "dict", name: "'id'" });
    expect(pins()).toBe(0);
  });

  it("tells fields from elements", () => {
    expect(canPinField(field)).toBe(true);
    expect(canPinField({ ...field, name: "" })).toBe(false);
    expect(canPinField({ ...field, name: "[0..99]" })).toBe(false);
    expect(canPinField({ ...field, name: "2fa" })).toBe(true);
  });
});
