import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import styles from "./EnvDialog.module.css";
import { usePlatform } from "@/platform/platformInfo";
import { EnvDialog } from "./EnvDialog";

vi.mock("@/platform/clipboard", () => ({
  writeClipboardText: vi.fn(async () => {}),
  readClipboardPlainText: vi.fn(async () => {
    throw new Error("clipboard unavailable");
  }),
}));

import { writeClipboardText } from "@/platform/clipboard";

const initialOs = usePlatform.getState().os;
beforeEach(() => usePlatform.setState({ os: "linux" }));
afterEach(() => {
  cleanup();
  usePlatform.setState({ os: initialOs });
});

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

  it("Shift+click replaces the previous range, and a plain click goes back to one row", () => {
    render(
      <EnvDialog
        env={{ A: "1", B: "2", C: "3", D: "4" }}
        includeSystemEnv={false}
        onOk={() => {}}
        onClose={() => {}}
      />,
    );
    const selection = () => [0, 1, 2, 3].filter(selectedRow);
    fireEvent.mouseDown(cell(1), { button: 0 });
    fireEvent.mouseDown(cell(3), { button: 0, shiftKey: true });
    fireEvent.mouseDown(cell(0), { button: 0, shiftKey: true });
    expect(selection()).toEqual([0, 1]);
    fireEvent.mouseDown(cell(0), { button: 0 });
    expect(selection()).toEqual([0]);
  });

  it("follows keyboard focus after a click in the field that already had it", () => {
    render(<EnvDialog env={{ A: "1", B: "2", C: "3" }} includeSystemEnv={false} onOk={() => {}} onClose={() => {}} />);
    act(() => cell(0).focus());
    fireEvent.mouseDown(cell(0), { button: 0 });
    act(() => cell(1).focus());
    expect([0, 1, 2].filter(selectedRow)).toEqual([1]);
  });

  it("Shift+click in the only selected row is left to its field", () => {
    render(<EnvDialog env={{ A: "1", B: "2" }} includeSystemEnv={false} onOk={() => {}} onClose={() => {}} />);
    act(() => cell(0).focus());
    expect(fireEvent.mouseDown(cell(0), { button: 0, shiftKey: true })).toBe(true);
    expect(fireEvent.mouseDown(cell(1), { button: 0, shiftKey: true })).toBe(false);
  });

  it("with no selection Copy still exports every row", async () => {
    render(<EnvDialog env={{ A: "1", B: "2" }} includeSystemEnv={false} onOk={() => {}} onClose={() => {}} />);
    await copySelected();
    expect(writeClipboardText).toHaveBeenLastCalledWith("A=1\nB=2");
  });
});

describe("env dialog without system variables", () => {
  it("hides Include system environment variables", () => {
    render(<EnvDialog env={{ A: "1" }} onOk={() => {}} onClose={() => {}} />);
    expect(screen.queryByRole("checkbox", { name: "Include system environment variables" })).toBeNull();
    expect(screen.queryByRole("table", { name: "System environment variables" })).toBeNull();
    expect(screen.getByRole("table", { name: "User environment variables" })).toBeInTheDocument();
  });
});
