import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { EditorView } from "@codemirror/view";
import { MemberChooserDialog } from "./MemberChooserDialog";
import { chooseMembers, useMemberChooser } from "./memberChooser";

const view = { focus: vi.fn() } as unknown as EditorView;
const members = [
  { id: "a", label: "area", detail: "(self)", icon: "method", group: "Shape" },
  { id: "b", label: "describe", detail: "(self)", icon: "method", group: "Shape" },
  { id: "c", label: "__repr__", detail: "(self)", icon: "method", group: "Base" },
];

function open(items = members) {
  render(<MemberChooserDialog />);
  let chosen!: Promise<string[] | null>;
  act(() => void (chosen = chooseMembers(view, { title: "Select Methods to Override", members: items })));
  return { chosen, list: screen.getByRole("listbox"), ok: screen.getByRole("button", { name: "OK" }) };
}
const selected = () => screen.getAllByRole("option").map((o) => o.getAttribute("aria-selected") === "true");

describe("MemberChooserDialog", () => {
  it("groups the members and resolves with the ones clicked (⌘ adds) in list order", async () => {
    const { chosen, ok } = open();
    expect(screen.getByText("Shape")).toBeTruthy();
    expect(screen.getByText("Base")).toBeTruthy();
    expect((ok as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("__repr__"));
    fireEvent.click(screen.getByText("area"), { metaKey: true });
    fireEvent.click(ok);
    await expect(chosen).resolves.toEqual(["a", "c"]);
    expect(useMemberChooser.getState().request).toBeNull();
  });

  it("selects a row with a click and leaves no checkboxes", () => {
    open();
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
    fireEvent.click(screen.getByText("describe"));
    expect(selected()).toEqual([false, true, false]);
    fireEvent.click(screen.getByText("area"));
    expect(selected()).toEqual([true, false, false]);
  });

  it("moves with the arrows, and Shift+arrows grow and shrink the selection", () => {
    const { list } = open();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(selected()).toEqual([false, true, false]);
    fireEvent.keyDown(list, { key: "ArrowDown", shiftKey: true });
    expect(selected()).toEqual([false, true, true]);
    fireEvent.keyDown(list, { key: "ArrowUp", shiftKey: true });
    expect(selected()).toEqual([false, true, false]);
    fireEvent.keyDown(list, { key: "ArrowUp", shiftKey: true });
    expect(selected()).toEqual([true, true, false]);
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(selected()).toEqual([false, true, false]);
  });

  it("toggles the active row with Space and selects all with ⌘A", () => {
    const { list } = open();
    fireEvent.keyDown(list, { key: " " });
    expect(selected()).toEqual([true, false, false]);
    fireEvent.keyDown(list, { key: " " });
    expect(selected()).toEqual([false, false, false]);
    fireEvent.keyDown(list, { key: "a", metaKey: true });
    expect(selected()).toEqual([true, true, true]);
  });

  it("selects and clears every member with the footer button", async () => {
    const { chosen } = open();
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    expect(screen.getByRole("button", { name: "Select None" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Select None" }));
    expect((screen.getByRole("button", { name: "OK" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await expect(chosen).resolves.toEqual(["a", "b", "c"]);
  });

  it("resolves with null when cancelled", async () => {
    const { chosen } = open();
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(chosen).resolves.toBeNull();
  });

  it("accepts the selection with Enter in the list, and a row with a double click", async () => {
    const { chosen, list } = open();
    fireEvent.keyDown(list, { key: "Enter" });
    expect(useMemberChooser.getState().request).not.toBeNull();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    await expect(chosen).resolves.toEqual(["b"]);

    let again!: Promise<string[] | null>;
    act(() => void (again = chooseMembers(view, { title: "Select Methods to Override", members })));
    const row = screen.getByText("__repr__");
    fireEvent.click(row);
    fireEvent.click(row);
    fireEvent.doubleClick(row);
    await expect(again).resolves.toEqual(["c"]);
  });
});
