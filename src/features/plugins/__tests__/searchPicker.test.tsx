import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PickerAction, PickerPage } from "@/bindings";
import { InputDialogsHost } from "@/workbench/inputDialogs";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { handleRuntimeEvent } from "../runtimeUi";

function show(multiple: boolean, lookup: (action: Extract<PickerAction, { kind: "search" }>) => Promise<PickerPage>) {
  const pickerAction = vi.fn(async (_id: string, action: PickerAction) =>
    action.kind === "search" ? lookup(action) : null,
  );
  setPluginsBackend({ ...createMemoryPluginsBackend(), pickerAction });
  render(<InputDialogsHost />);
  act(() => {
    handleRuntimeEvent({
      type: "promptRequested",
      pluginId: "test.picker",
      promptId: "7",
      prompt: {
        kind: "searchPick",
        title: "Reviewers",
        multiple,
        items: [{ key: "a", label: "Alice", description: null }],
      },
    });
  });
  const input = screen.getByRole("textbox", { name: "Reviewers" });
  return { input, type: (value: string) => fireEvent.change(input, { target: { value } }), pickerAction };
}

const bob = { key: "b", label: "Bob", description: null };
const carol = { key: "c", label: "Carol", description: null };

afterEach(async () => {
  await act(async () => void handleRuntimeEvent({ type: "promptClosed", promptId: "7" }));
  cleanup();
  setPluginsBackend(null);
});

describe("plugin search picker", () => {
  it("filters immediately, debounces, retries the same cursor, and confirms hidden choices once", async () => {
    let fail = true;
    const { type, input, pickerAction } = show(true, async ({ cursor }) => {
      if (!cursor) return { items: [bob], next: "page-2" };
      if (fail) {
        fail = false;
        throw new Error("Offline");
      }
      return { items: [bob, carol], next: null };
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Alice" }));
    type("t");
    expect(screen.queryByText("Alice")).toBeNull();
    type("te");
    type("team");
    expect(pickerAction).not.toHaveBeenCalled();
    await screen.findByText("Bob");
    expect(pickerAction).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("Offline");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Carol");
    expect(pickerAction.mock.calls.slice(1).map(([, action]) => action)).toEqual([
      { kind: "search", text: "team", request: 2, cursor: "page-2" },
      { kind: "search", text: "team", request: 3, cursor: "page-2" },
    ]);
    expect(screen.getAllByRole("checkbox", { name: "Bob" })).toHaveLength(1);
    expect(screen.getByRole("checkbox", { name: "Bob" })).toBeChecked();
    type("Carol");
    expect(screen.getByText("Carol")).toBeVisible();
    expect(screen.queryByText("Bob")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(pickerAction).toHaveBeenLastCalledWith("7", { kind: "finish", keys: ["a", "b"] }));
  });

  it("cancels superseded work and ignores a late reply even if the provider returns it", async () => {
    let resolve!: (value: PickerPage) => void;
    const late = new Promise<PickerPage>((done) => {
      resolve = done;
    });
    const { input, type, pickerAction } = show(false, async ({ text }) =>
      text === "b" ? late : { items: [carol], next: null },
    );
    type("b");
    await waitFor(() => expect(pickerAction).toHaveBeenCalledTimes(1));
    type("car");
    expect(pickerAction).toHaveBeenCalledWith("7", { kind: "cancel", request: 1 });
    await screen.findByText("Carol");
    await act(async () => resolve({ items: [bob], next: null }));
    expect(screen.queryByText("Bob")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(pickerAction).toHaveBeenLastCalledWith("7", { kind: "finish", keys: ["c"] }));
  });

  it("dismisses with no answer on Escape and releases an in-flight request", async () => {
    const { input, type, pickerAction } = show(true, () => new Promise(() => {}));
    fireEvent.click(screen.getByRole("checkbox", { name: "Alice" }));
    type("bob");
    await waitFor(() => expect(pickerAction).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(pickerAction).toHaveBeenCalledWith("7", { kind: "finish", keys: null }));
    expect(pickerAction).toHaveBeenCalledWith("7", { kind: "cancel", request: 1 });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
