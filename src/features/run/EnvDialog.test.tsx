import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import styles from "./Run.module.css";
import { clickedSelection, copiedRows, EnvDialog, rowsText, type EnvRow } from "./EnvDialog";

vi.mock("@/platform/clipboard", () => ({
  writeClipboardText: vi.fn(async () => {}),
  readClipboardPlainText: vi.fn(async () => {
    throw new Error("clipboard unavailable");
  }),
}));

import { writeClipboardText } from "@/platform/clipboard";

afterEach(cleanup);

const rows: EnvRow[] = [
  { key: "A", value: "1" },
  { key: "B", value: "2" },
  { key: "C", value: "3" },
  { key: "D", value: "4" },
];

// Data rows carry an input; table headers (user and system) don't.
const rowCells = () =>
  screen
    .getAllByRole("row")
    .map((row) => row.querySelector("input")!)
    .filter(Boolean);
const cell = (i: number) => rowCells()[i]!;
const rowOf = (input: HTMLInputElement) => input.closest('[role="row"]')!;
const selectedRow = (i: number) => rowOf(cell(i)).classList.contains(styles.editItemSelected!);
const copyButton = () => screen.getAllByRole("button", { name: "Copy" })[0]!;
const removeButton = () => screen.getAllByRole("button", { name: "Remove" })[0]!;

async function copySelected() {
  await act(async () => fireEvent.click(copyButton()));
}

describe("env variable multi-select", () => {
  it("plain clicks select one row and copy just that row", async () => {
    render(
      <EnvDialog
        env={{ A: "1", B: "2", C: "3", D: "4" }}
        includeSystemEnv={false}
        onOk={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.mouseDown(cell(0), { button: 0 });
    expect(selectedRow(0)).toBe(true);
    await copySelected();
    expect(writeClipboardText).toHaveBeenCalledWith("A=1");
  });

  it("Ctrl+click toggles rows and Copy joins the selected ones in table order", async () => {
    render(
      <EnvDialog
        env={{ A: "1", B: "2", C: "3", D: "4" }}
        includeSystemEnv={false}
        onOk={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.mouseDown(cell(0), { button: 0 });
    fireEvent.mouseDown(cell(2), { button: 0, ctrlKey: true });
    expect(selectedRow(0)).toBe(true);
    expect(selectedRow(2)).toBe(true);
    expect(selectedRow(1)).toBe(false);
    await copySelected();
    expect(writeClipboardText).toHaveBeenLastCalledWith("A=1\nC=3");
  });

  it("Shift+click selects the range from the anchor and Copy covers every selected row", async () => {
    render(
      <EnvDialog
        env={{ A: "1", B: "2", C: "3", D: "4" }}
        includeSystemEnv={false}
        onOk={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.mouseDown(cell(1), { button: 0 });
    fireEvent.mouseDown(cell(3), { button: 0, shiftKey: true });
    expect(selectedRow(1)).toBe(true);
    expect(selectedRow(2)).toBe(true);
    expect(selectedRow(3)).toBe(true);
    await copySelected();
    expect(writeClipboardText).toHaveBeenLastCalledWith("B=2\nC=3\nD=4");
  });

  it("Remove deletes every selected row and clears the selection", async () => {
    render(
      <EnvDialog
        env={{ A: "1", B: "2", C: "3", D: "4" }}
        includeSystemEnv={false}
        onOk={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.mouseDown(cell(1), { button: 0 });
    fireEvent.mouseDown(cell(2), { button: 0, ctrlKey: true });
    await act(async () => fireEvent.click(removeButton()));
    const keys = rowCells().map((i) => (i as HTMLInputElement).value);
    expect(keys).toEqual(["A", "D"]);
  });

  it("with no selection Copy still exports every row", async () => {
    render(<EnvDialog env={{ A: "1", B: "2" }} includeSystemEnv={false} onOk={() => {}} onClose={() => {}} />);
    await copySelected();
    expect(writeClipboardText).toHaveBeenLastCalledWith("A=1\nB=2");
  });
});

describe("clickedSelection", () => {
  it("plain click collapses to the clicked row", () => {
    expect(clickedSelection(new Set([1, 2]), 3, 1, {})).toEqual(new Set([3]));
  });
  it("ctrl toggles; shift fills the range from the anchor either direction", () => {
    expect(clickedSelection(new Set([1]), 2, 1, { ctrl: true })).toEqual(new Set([1, 2]));
    expect(clickedSelection(new Set([1, 2]), 1, 1, { ctrl: true })).toEqual(new Set([2]));
    expect(clickedSelection(new Set(), 3, 1, { shift: true })).toEqual(new Set([1, 2, 3]));
    expect(clickedSelection(new Set(), 1, 3, { shift: true })).toEqual(new Set([1, 2, 3]));
  });
});

describe("copiedRows", () => {
  it("returns selected rows in index order and ignores stale indices", () => {
    expect(copiedRows(rows, new Set([2, 0]))).toEqual([rows[0], rows[2]]);
    expect(copiedRows(rows, new Set([9]))).toEqual([]);
    expect(copiedRows(rows, new Set())).toEqual(rows);
    expect(rowsText(copiedRows(rows, new Set([3, 1])))).toBe("B=2\nD=4");
  });
});
