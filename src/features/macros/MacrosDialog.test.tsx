import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MessagesHost } from "@/workbench/messages";
import { MacrosDialogHost, showEditMacros } from "./MacrosDialog";
import { _reloadMacros, saveMacro, STORAGE_KEY, syncMacrosFromStorage, useMacros, type MacroStep } from "./model";

const typed: MacroStep = { kind: "text", text: "hello" };
const enter: MacroStep = { kind: "key", key: "Enter" };
const again: MacroStep = { kind: "text", text: "again" };

describe("Edit Macros", () => {
  beforeEach(() => {
    localStorage.clear();
    _reloadMacros();
    saveMacro("First", [typed, enter, again]);
    saveMacro("Second", [enter, typed]);
    render(
      <>
        <MacrosDialogHost />
        <MessagesHost />
      </>,
    );
    act(showEditMacros);
  });

  afterEach(cleanup);

  const steps = () =>
    within(screen.getByRole("listbox", { name: "Recorded steps" }))
      .queryAllByRole("option")
      .map((o) => o.textContent);
  const removeStep = () => screen.getByRole("button", { name: "Remove Step" });

  it("removes the selected recorded step of the selected macro", () => {
    expect(steps()).toEqual(['Type "hello"', "Press Enter", 'Type "again"']);
    fireEvent.mouseDown(screen.getByRole("option", { name: "Press Enter" }));
    fireEvent.click(removeStep());
    expect(steps()).toEqual(['Type "hello"', 'Type "again"']);
    _reloadMacros();
    expect(useMacros.getState().saved).toEqual([
      { name: "First", steps: [typed, again] },
      { name: "Second", steps: [enter, typed] },
    ]);
  });

  it("keeps a step selected after removing the last one, and disables Remove on an empty macro", () => {
    fireEvent.mouseDown(screen.getByRole("option", { name: 'Type "again"' }));
    fireEvent.click(removeStep());
    expect(steps()).toEqual(['Type "hello"', "Press Enter"]);
    fireEvent.click(removeStep());
    fireEvent.click(removeStep());
    expect(steps()).toEqual([]);
    expect(removeStep()).toBeDisabled();
    expect(useMacros.getState().saved[0]).toEqual({ name: "First", steps: [] });
  });

  it("starts at the first step of another macro", () => {
    fireEvent.mouseDown(screen.getByRole("option", { name: 'Type "again"' }));
    fireEvent.mouseDown(screen.getByRole("option", { name: "Second" }));
    expect(steps()).toEqual(["Press Enter", 'Type "hello"']);
    fireEvent.click(removeStep());
    expect(useMacros.getState().saved).toEqual([
      { name: "First", steps: [typed, enter, again] },
      { name: "Second", steps: [typed] },
    ]);
  });

  it("starts at the first step of the macro that takes a deleted one's place", async () => {
    fireEvent.mouseDown(screen.getByRole("option", { name: 'Type "again"' }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Macro" }));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Delete" })));
    expect(steps()).toEqual(["Press Enter", 'Type "hello"']);
    fireEvent.click(removeStep());
    expect(useMacros.getState().saved).toEqual([{ name: "Second", steps: [typed] }]);
  });

  it("stays on the selected macro when another window deletes one above it", () => {
    const stopSync = syncMacrosFromStorage();
    fireEvent.mouseDown(screen.getByRole("option", { name: "Second" }));
    act(() => {
      const saved = [
        { name: "Second", steps: [enter, typed] },
        { name: "Third", steps: [again] },
      ];
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ last: null, saved }));
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
    });
    expect(steps()).toEqual(["Press Enter", 'Type "hello"']);
    fireEvent.click(removeStep());
    expect(useMacros.getState().saved).toEqual([
      { name: "Second", steps: [typed] },
      { name: "Third", steps: [again] },
    ]);
    stopSync();
  });
});
