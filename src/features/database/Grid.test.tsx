import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { executeAction, getAction, isActionEnabled, registerActions } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { ContextMenuHost } from "@/ui";
import { within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { DataView } from "./DataView";
import { boundRange, Grid, gridRowHeight } from "./Grid";
import { useProject } from "@/platform/project";
import { notifications, provideNotificationService } from "@/workbench/contributions";
import { CELL_PREVIEW_LIMIT, cellPreview } from "./cellPreview";
import { exportData } from "./export";
import { installCellActions } from "./cellActions";
import { mockGridClipboard } from "./gridClipboardTestUtils";
import { installValueEditorActions } from "./valueEditorActions";

let disposeCellActions: () => void;
beforeEach(() => {
  useKeymap.setState({ preset: "intellij-macos", overrides: {} });
  const disposeActions = installCellActions();
  const disposeKeys = installKeyboardDispatcher();
  disposeCellActions = () => {
    disposeKeys();
    disposeActions();
  };
});
afterEach(() => disposeCellActions());

const { measure } = vi.hoisted(() => ({ measure: vi.fn() }));

vi.mock("@tanstack/react-virtual", async () => {
  const { useMemo } = await import("react");
  return {
    useVirtualizer: ({ count }: { count: number }) =>
      useMemo(
        () => ({
          getTotalSize: () => count * 24,
          getVirtualItems: () =>
            Array.from({ length: count }, (_, index) => ({ index, start: index * 24, key: index })),
          scrollToIndex: () => {},
          measure,
        }),
        [count],
      ),
  };
});

describe("database grid", () => {
  it("grows its rows with Editor › Font › Size so a larger font is not clipped (#8625)", () => {
    expect([gridRowHeight(undefined), gridRowHeight(13), gridRowHeight(18)]).toEqual([24, 24, 29]);
    try {
      render(<Grid columns={[{ name: "a", type: "text" }]} rowCount={2} value={() => "x"} />);
      measure.mockClear();
      act(() => useProject.setState({ settings: { editor: { fontSize: 18 } } as never }));
      expect(measure).toHaveBeenCalled();
      const rows = screen.getAllByRole("row");
      expect(rows.map((row) => row.style.height)).toEqual(["29px", "29px", "29px"]);
    } finally {
      useProject.setState({ settings: null });
    }
  });

  const disposers: Array<() => void> = [];
  afterEach(() => {
    disposers
      .splice(0)
      .reverse()
      .forEach((dispose) => dispose());
  });
  it("keeps result columns with identical SQL aliases distinct", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(
        <Grid
          columns={[
            { name: "alias", type: "integer" },
            { name: "alias", type: "text" },
          ]}
          rowCount={1}
          value={(_, column) => (column === 0 ? "1" : "one")}
        />,
      );
      expect(screen.getAllByRole("columnheader", { name: "alias" })).toHaveLength(2);
      expect(screen.getAllByRole("gridcell").map((cell) => cell.textContent)).toEqual(["1", "one"]);
      expect(errors.mock.calls.some(([message]) => String(message).includes("same key"))).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  it("drags a rectangle and copies it as TSV through the Windows dispatcher", () => {
    useKeymap.setState({ preset: "intellij-windows", overrides: {} });
    const globalCopy = vi.fn();
    disposers.push(registerActions([{ id: "edit.copy", title: "Copy", run: globalCopy }]), installKeyboardDispatcher());
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <Grid
        columns={[
          { name: "a", type: "text" },
          { name: "b", type: "text" },
        ]}
        rowCount={2}
        value={(r, c) =>
          [
            ["one", "two"],
            ["three", "four"],
          ][r]![c]!
        }
      />,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[3]!);
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "c", code: "KeyC", ctrlKey: true });
    expect(writeText).toHaveBeenCalledWith("one\ttwo\nthree\tfour");
    expect(globalCopy).not.toHaveBeenCalled();
  });
  it("drags a column header onto another to reorder it", () => {
    const onMoveColumn = vi.fn();
    render(
      <Grid
        columns={[
          { name: "a", type: "text" },
          { name: "b", type: "text" },
          { name: "c", type: "text" },
        ]}
        rowCount={1}
        value={() => "x"}
        onMoveColumn={onMoveColumn}
        onSort={vi.fn()}
      />,
    );
    const headers = screen.getAllByRole("columnheader");
    const grid = screen.getByRole("grid");
    vi.spyOn(grid, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 120));
    fireEvent.mouseDown(headers[2]!, { button: 0, clientX: 240, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 64, clientY: 10 });
    expect(headers[2]!.className).toContain("columnLifted");
    expect(screen.getAllByRole("gridcell")[2]!.className).toContain("columnLifted");
    expect(headers[0]!.className).toContain("columnRight");
    expect(onMoveColumn).not.toHaveBeenCalled();
    fireEvent.pointerUp(window, { clientX: 64, clientY: 10 });
    expect(onMoveColumn).toHaveBeenCalledExactlyOnceWith(2, 0);
    expect(headers[2]!.className).not.toContain("columnLifted");
  });
  it.each(["escape", "pointercancel", "blur", "outside", "back"])(
    "cancels a column drag without sorting (%s)",
    (reason) => {
      const onMoveColumn = vi.fn();
      const onSort = vi.fn();
      render(
        <Grid
          columns={[
            { name: "a", type: "text" },
            { name: "b", type: "text" },
          ]}
          rowCount={1}
          value={() => "x"}
          onMoveColumn={onMoveColumn}
          onSort={onSort}
        />,
      );
      const grid = screen.getByRole("grid");
      vi.spyOn(grid, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 120));
      const header = screen.getAllByRole("columnheader")[0]!;
      fireEvent.mouseDown(header, { button: 0, clientX: 60, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 170, clientY: 10 });
      expect(header.className).toContain("columnLifted");
      if (reason === "escape") fireEvent.keyDown(window, { key: "Escape" });
      if (reason === "pointercancel") fireEvent.pointerCancel(window);
      if (reason === "blur") fireEvent.blur(window);
      fireEvent.pointerUp(window, { clientX: reason === "back" ? 60 : 170, clientY: reason === "outside" ? 200 : 10 });
      expect(onMoveColumn).not.toHaveBeenCalled();
      expect(onSort).not.toHaveBeenCalled();
      expect(grid.style.getPropertyValue("--column-offset")).toBe("");
      expect(header.className).not.toContain("columnLifted");
    },
  );
  it("sorts the column when the header is pressed and released without moving", () => {
    const onSort = vi.fn();
    render(
      <Grid
        columns={[{ name: "a", type: "text" }]}
        rowCount={1}
        value={() => "x"}
        onSort={onSort}
        onMoveColumn={vi.fn()}
      />,
    );
    const header = screen.getByRole("columnheader");
    fireEvent.mouseDown(header, { button: 0 });
    act(() => {
      fireEvent.pointerUp(window);
    });
    expect(onSort).toHaveBeenCalledWith("a", false);
  });
  it("leaves the header non-draggable when the caller cannot reorder columns", () => {
    render(<Grid columns={[{ name: "a", type: "text" }]} rowCount={1} value={() => "x"} />);
    const onMoveColumn = vi.fn();
    fireEvent.mouseDown(screen.getByRole("columnheader"), { button: 0 });
    act(() => {
      fireEvent.pointerUp(window);
    });
    expect(onMoveColumn).not.toHaveBeenCalled();
  });
  it("selects every cell when the corner header above the row numbers is clicked (#11362)", () => {
    render(
      <Grid
        columns={[
          { name: "a", type: "text" },
          { name: "b", type: "text" },
        ]}
        rowCount={2}
        value={(r, c) => `${c}${r}`}
      />,
    );
    // The header row's first child is the corner cell above the row numbers column.
    fireEvent.mouseDown(screen.getAllByRole("row")[0]!.firstElementChild!, { button: 0 });
    expect(screen.getAllByRole("gridcell").filter((c) => c.getAttribute("aria-selected") === "true")).toHaveLength(4);
  });
  it("adds and removes separate rows with ⌘-click on their numbers, and drags across numbers for a range", () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const data = [
      ["1", "a"],
      ["2", "b"],
      ["3", "c"],
      ["4", "d"],
    ];
    render(
      <Grid
        columns={[
          { name: "id", type: "INTEGER" },
          { name: "name", type: "TEXT" },
        ]}
        rowCount={4}
        value={(r, c) => data[r]![c]!}
      />,
    );
    const number = (r: number) => screen.getAllByRole("row")[r + 1]!.firstElementChild!;
    const copied = () => {
      writeText.mockClear();
      fireEvent.keyDown(screen.getByRole("grid"), { key: "c", metaKey: true });
      return writeText.mock.calls[0]?.[0];
    };
    fireEvent.mouseDown(number(0), { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(number(2), { button: 0, metaKey: true });
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(number(3), { button: 0, metaKey: true });
    fireEvent.mouseUp(window);
    expect(copied()).toBe("1\ta\n3\tc\n4\td");
    // ⌘-click on a selected row takes it out again.
    fireEvent.mouseDown(number(2), { button: 0, metaKey: true });
    fireEvent.mouseUp(window);
    expect(copied()).toBe("1\ta\n4\td");
    // A plain click starts over; dragging down the numbers selects whole rows.
    fireEvent.mouseDown(number(1), { button: 0 });
    fireEvent.mouseEnter(number(2));
    fireEvent.mouseUp(window);
    expect(copied()).toBe("2\tb\n3\tc");
  });
  it("copies the selection in the extractor's format for plain ⌘C", () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const data = [
      ["1", "Shanghai"],
      ["2", "Bei'jing"],
      ["3", null],
    ];
    render(
      <Grid
        columns={[
          { name: "id", type: "INTEGER" },
          { name: "city", type: "TEXT" },
        ]}
        rowCount={3}
        value={(r, c) => data[r]![c]!}
        copyFormat="onerow"
      />,
    );
    const cells = screen.getAllByRole("gridcell");
    // A column of three cells: the values on one line.
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[4]!);
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledWith("1, 2, 3");
    // Text values are single-quoted with `'` doubled; nulls are NULL.
    writeText.mockClear();
    fireEvent.mouseDown(cells[1]!, { button: 0 });
    fireEvent.mouseEnter(cells[5]!);
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledWith("'Shanghai', 'Bei''jing', NULL");
    // Several columns join in reading order, all on one line.
    writeText.mockClear();
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[3]!);
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledWith("1, 'Shanghai', 2, 'Bei''jing'");
  });
  it("copies a selection as CSV with ⌘C when the extractor is csv", () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <Grid
        columns={[
          { name: "a", type: "text" },
          { name: "b", type: "text" },
        ]}
        rowCount={2}
        value={(r, c) =>
          [
            ["one", "two"],
            ["three", "four"],
          ][r]![c]!
        }
        copyFormat="csv"
      />,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[3]!);
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledWith("one,two\r\nthree,four");
  });
  it.each([
    ["Last-Level-Support", "EndOfOrder", "Last-Level-Support,EndOfOrder"],
    ["North, East", 'line 1\n"line 2"', '"North, East","line 1\n""line 2"""'],
    ["Last-Level-Support", "End,Of\tOrder", 'Last-Level-Support,"End,Of\tOrder"'],
    ["Last-Level-Support", "End\tOfOrder", 'Last-Level-Support,"End\tOfOrder"'],
  ])("pastes a row copied as CSV into a new row (%j, %j)", (team, status, csv) => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[
          { name: "team", type: "text" },
          { name: "status", type: "text" },
        ]}
        rowCount={2}
        value={(row, col) => (row === 0 ? [team, status][col]! : null)}
        rowState={(row) => (row === 1 ? "inserted" : null)}
        copyFormat="csv"
        editable
        onEdit={onEdit}
      />,
    );
    const [, source, target] = screen.getAllByRole("row");
    fireEvent.mouseDown(source!.firstElementChild!, { button: 0 });
    fireEvent.mouseUp(window);
    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "c", metaKey: true });
    expect(writeText).toHaveBeenCalledWith(csv);
    fireEvent.mouseDown(target!.firstElementChild!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.paste(grid, { clipboardData: { getData: () => writeText.mock.calls[0]![0] } });
    expect(onEdit.mock.calls).toEqual([
      [1, 0, team],
      [1, 1, status],
    ]);
  });
  it.each(["csv", "tsv", "json", "markdown", "html", "onerow", "sql"] as const)(
    "keeps the original rectangle between data grids when copying as %s",
    async (format) => {
      const { writeText, clipboardData } = mockGridClipboard();
      const columns = [
        { name: "a", type: "text" },
        { name: "b", type: "text" },
      ];
      const rows = [
        [null, ""],
        ["a\tb", "c\nd"],
      ];
      const onPasteRows = vi.fn();
      render(
        <>
          <DataView
            columns={columns}
            rowCount={2}
            value={(r, c) => rows[r]![c]!}
            panel={null}
            onPanelChange={() => {}}
            extractor={{
              value: format,
              onChange: () => {},
              // The second row is a pending insert, absent from the exported page.
              table: () => ({ columns, rows: rows.slice(0, 1), table: "items", driver: "sqlite" }),
            }}
          />
          <Grid columns={columns} rowCount={1} value={() => null} editable onEdit={vi.fn()} onPasteRows={onPasteRows} />
        </>,
      );
      const [source, target] = screen.getAllByRole("grid");
      const cells = within(source!).getAllByRole("gridcell");
      fireEvent.mouseDown(cells[0]!, { button: 0 });
      fireEvent.mouseEnter(cells[3]!);
      fireEvent.mouseUp(window);
      await act(async () => {
        fireEvent.keyDown(source!, { key: "c", ctrlKey: true });
      });
      const text = writeText.mock.lastCall![0] as string;
      if (format === "sql") expect(text).toContain("a\tb");
      if (format === "json") expect(JSON.parse(text)).toHaveLength(2);
      fireEvent.mouseDown(within(target!).getAllByRole("gridcell")[0]!, { button: 0 });
      fireEvent.mouseUp(window);
      fireEvent.paste(target!, { clipboardData });
      expect(onPasteRows).toHaveBeenCalledWith(0, [
        { row: 0, values: rows[0] },
        { row: 1, values: rows[1] },
      ]);
    },
  );

  it("rejects an oversized paste before changing any cells", () => {
    const onPasteRows = vi.fn();
    const message = vi.spyOn(console, "info").mockImplementation(() => {});
    render(
      <Grid
        columns={[
          { name: "a", type: "text" },
          { name: "b", type: "text" },
        ]}
        rowCount={1}
        value={() => null}
        editable
        onEdit={vi.fn()}
        onPasteRows={onPasteRows}
      />,
    );
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[1]!, { button: 0 });
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "a\tb\nc\td" } });
    expect(onPasteRows).not.toHaveBeenCalled();
    expect(message).toHaveBeenCalledWith(expect.stringContaining("Not enough columns"));
    message.mockRestore();
  });

  it("pastes through the grid context menu", async () => {
    const readText = vi.fn().mockResolvedValue("left\tright");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
    const onPasteRows = vi.fn();
    render(
      <>
        <ContextMenuHost />
        <Grid
          columns={[
            { name: "a", type: "text" },
            { name: "b", type: "text" },
          ]}
          rowCount={1}
          value={() => null}
          editable
          onEdit={vi.fn()}
          onPasteRows={onPasteRows}
        />
      </>,
    );
    const cell = screen.getAllByRole("gridcell")[0]!;
    fireEvent.mouseDown(cell, { button: 2 });
    fireEvent.contextMenu(cell, { clientX: 5, clientY: 5 });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /^Paste/ }));
    });
    expect(onPasteRows).toHaveBeenCalledWith(0, [{ row: 0, values: ["left", "right"] }]);
  });

  it.each(["North, East", "", null])("fills the entire mouse selection from one copied cell (%j)", async (value) => {
    const { clipboardData } = mockGridClipboard();
    const onPasteRows = vi.fn();
    render(
      <Grid
        columns={["a", "b", "c"].map((name) => ({ name, type: "text" }))}
        rowCount={3}
        value={() => value}
        editable
        onEdit={vi.fn()}
        onPasteRows={onPasteRows}
      />,
    );
    const grid = screen.getByRole("grid");
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseUp(window);
    await act(async () => fireEvent.keyDown(grid, { key: "c", ctrlKey: true }));
    fireEvent.mouseDown(cells[8]!, { button: 0 });
    fireEvent.mouseEnter(cells[3]!);
    fireEvent.mouseUp(window);
    fireEvent.paste(grid, { clipboardData });
    expect(onPasteRows).toHaveBeenCalledExactlyOnceWith(0, [
      { row: 1, values: [value, value, value] },
      { row: 2, values: [value, value, value] },
    ]);
    expect(cells.filter((cell) => cell.getAttribute("aria-selected") === "true")).toHaveLength(6);
  });

  it("pastes a copied rectangle once at the top left of a larger selection", async () => {
    const { clipboardData } = mockGridClipboard();
    const onPasteRows = vi.fn();
    render(
      <Grid
        columns={["a", "b", "c"].map((name) => ({ name, type: "text" }))}
        rowCount={4}
        value={(r, c) => String(r * 3 + c)}
        editable
        onEdit={vi.fn()}
        onPasteRows={onPasteRows}
      />,
    );
    const grid = screen.getByRole("grid");
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[4]!);
    fireEvent.mouseUp(window);
    await act(async () => fireEvent.keyDown(grid, { key: "c", ctrlKey: true }));
    fireEvent.mouseDown(cells[11]!, { button: 0 });
    fireEvent.mouseEnter(cells[6]!);
    fireEvent.mouseUp(window);
    fireEvent.paste(grid, { clipboardData });
    expect(onPasteRows).toHaveBeenCalledExactlyOnceWith(0, [
      { row: 2, values: ["0", "1"] },
      { row: 3, values: ["3", "4"] },
    ]);
  });

  it("fills only selected non-deleted rows from the paste menu", async () => {
    const readText = vi.fn().mockResolvedValue("same");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
    const onPasteRows = vi.fn();
    render(
      <>
        <ContextMenuHost />
        <Grid
          columns={["a", "b"].map((name) => ({ name, type: "text" }))}
          rowCount={4}
          value={() => null}
          editable
          onEdit={vi.fn()}
          rowState={(row) => (row === 1 ? "deleted" : null)}
          onPasteRows={onPasteRows}
        />
      </>,
    );
    const rows = screen.getAllByRole("row").slice(1);
    for (const row of [0, 1, 3]) {
      fireEvent.mouseDown(rows[row]!.firstElementChild!, { button: 0, metaKey: row !== 0 });
      fireEvent.mouseUp(window);
    }
    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: /^Paste/ })));
    expect(onPasteRows).toHaveBeenCalledExactlyOnceWith(0, [
      { row: 0, values: ["same", "same"] },
      { row: 3, values: ["same", "same"] },
    ]);
  });

  it("keeps a copied TSV column of comma-containing values in one column", () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onPasteRows = vi.fn();
    render(
      <Grid
        columns={[
          { name: "region", type: "text" },
          { name: "status", type: "text" },
        ]}
        rowCount={2}
        value={(row) => (row === 0 ? "North, East" : "South, West")}
        editable
        onEdit={vi.fn()}
        onPasteRows={onPasteRows}
      />,
    );
    const cells = screen.getAllByRole("gridcell");
    const grid = screen.getByRole("grid");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[2]!);
    fireEvent.mouseUp(window);
    fireEvent.keyDown(grid, { key: "c", ctrlKey: true });
    fireEvent.paste(grid, { clipboardData: { getData: () => writeText.mock.calls[0]![0] } });
    expect(onPasteRows).toHaveBeenCalledWith(0, [
      { row: 0, values: ["North, East"] },
      { row: 1, values: ["South, West"] },
    ]);
  });

  it("does not reuse a previous NULL when external text matches a grid copy", async () => {
    const { writeText } = mockGridClipboard();
    const onPasteRows = vi.fn();
    render(
      <Grid
        columns={[{ name: "a", type: "text" }]}
        rowCount={1}
        value={() => null}
        editable
        onEdit={vi.fn()}
        onPasteRows={onPasteRows}
      />,
    );
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    fireEvent.mouseUp(window);
    const grid = screen.getByRole("grid");
    await act(async () => fireEvent.keyDown(grid, { key: "c", ctrlKey: true }));
    expect(writeText).toHaveBeenCalledWith('""');
    await act(async () => fireEvent.paste(grid, { clipboardData: { getData: () => '""' } }));
    expect(onPasteRows).toHaveBeenCalledWith(0, [{ row: 0, values: [""] }]);
  });

  it("does not reload a truncated cell with a pending NULL", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const loadFull = vi.fn().mockResolvedValue(["original"]);
    render(
      <Grid
        columns={[{ name: "a", type: "text" }]}
        rowCount={1}
        value={() => null}
        truncated={() => 9999}
        isModified={() => true}
        loadFull={loadFull}
      />,
    );
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    fireEvent.mouseUp(window);
    await act(async () => fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true }));
    expect(loadFull).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledWith('""');
  });

  it("keeps comma-containing values intact in plain text and TSV pastes", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[
          { name: "team", type: "text" },
          { name: "status", type: "text" },
        ]}
        rowCount={1}
        value={() => null}
        copyFormat="csv"
        editable
        onEdit={onEdit}
      />,
    );
    const grid = screen.getByRole("grid");
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[0]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.paste(grid, { clipboardData: { getData: () => "North, East" } });
    expect(onEdit.mock.calls).toEqual([[0, 0, "North, East"]]);
    onEdit.mockClear();
    fireEvent.mouseDown(screen.getAllByRole("row")[1]!.firstElementChild!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.paste(grid, { clipboardData: { getData: () => "North, East\tOpen" } });
    expect(onEdit.mock.calls).toEqual([
      [0, 0, "North, East"],
      [0, 1, "Open"],
    ]);
  });
  it.each([
    [
      "a contiguous multi-row selection",
      (number: (r: number) => Element) => {
        fireEvent.mouseDown(number(0), { button: 0 });
        fireEvent.mouseUp(window);
        fireEvent.mouseDown(number(1), { button: 0, shiftKey: true });
        fireEvent.mouseUp(window);
      },
      0,
    ],
    [
      "a non-adjacent row added with Ctrl/Cmd-click",
      (number: (r: number) => Element) => {
        fireEvent.mouseDown(number(0), { button: 0 });
        fireEvent.mouseUp(window);
        fireEvent.mouseDown(number(1), { button: 0, metaKey: true });
        fireEvent.mouseUp(window);
      },
      1,
    ],
  ])("falls back to the normal grid paste for %s", (_label, select, leadRow) => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[
          { name: "id", type: "INTEGER" },
          { name: "name", type: "TEXT" },
        ]}
        rowCount={2}
        value={(row, col) => (row === 0 ? ["1", "Ann"][col]! : null)}
        rowState={(row) => (row === 1 ? "inserted" : null)}
        driver="postgres"
        pasteInsertTarget="public.users"
        pasteInsertColumns={["id", "name"]}
        editable
        onEdit={onEdit}
      />,
    );
    const number = (row: number) => screen.getAllByRole("row")[row + 1]!.firstElementChild!;
    select(number);
    const text = "INSERT INTO public.users (id, name) VALUES (9, 'Bad');";
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => text } });
    expect(onEdit.mock.calls).toEqual([[leadRow, 0, text]]);
  });
  it("pastes a rectangle as pending edits and skips deleted rows", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[
          { name: "a", type: "text" },
          { name: "b", type: "text" },
        ]}
        rowCount={2}
        value={() => "old"}
        editable
        onEdit={onEdit}
        rowState={(r) => (r === 1 ? "deleted" : null)}
      />,
    );
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[0]!, { button: 0 });
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "new\tother\nignored\tignored" } });
    expect(onEdit.mock.calls).toEqual([
      [0, 0, "new"],
      [0, 1, "other"],
    ]);
  });
});

describe("large database cells", () => {
  const full = JSON.stringify({ text: "\u8bf4\u660e text \u6df7\u5408 ".repeat(200_000), tail: "complete" });
  const columns = [{ name: "payload", type: "jsonb" }];

  it("preserves short values and truncates only beyond the preview limit", () => {
    for (const value of ["", "hello", "\u4e2d".repeat(CELL_PREVIEW_LIMIT)]) expect(cellPreview(value)).toBe(value);
    expect(cellPreview(full)).toBe(full.slice(0, CELL_PREVIEW_LIMIT) + "\u2026");
    expect(cellPreview("a".repeat(999) + "\ud83d\ude00tail")).toBe("a".repeat(999) + "\u2026");
  });

  it("bounds rendered text while copying and exporting the complete value", () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<Grid columns={columns} rowCount={1} value={() => full} />);
    const cell = screen.getByRole("gridcell");
    expect(cell.textContent).toBe(cellPreview(full));
    expect(cell.title).toBe(full.slice(0, 2000));
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledWith(full);
    expect(JSON.parse(exportData("json", { columns, rows: [[full]], table: "big", driver: "postgres" }))).toEqual([
      { payload: full },
    ]);
  });

  it("edits the full large value in a dialog and supports cancel and apply", () => {
    const onEdit = vi.fn();
    const large = "word ".repeat(40_000); // not JSON: the plain multi-line editor
    render(
      <Grid columns={[{ name: "note", type: "text" }]} rowCount={1} value={() => large} editable onEdit={onEdit} />,
    );
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(editor.tagName).toBe("TEXTAREA");
    expect(editor.value).toBe(large);
    fireEvent.change(editor, { target: { value: large + "changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: large + "changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onEdit).toHaveBeenCalledWith(0, 0, large + "changed");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps short values in the inline editor and preserves null display", () => {
    const onEdit = vi.fn();
    const { rerender } = render(<Grid columns={columns} rowCount={1} value={() => "short"} editable onEdit={onEdit} />);
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    expect(screen.getByRole("textbox").tagName).toBe("INPUT");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "updated" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onEdit).toHaveBeenCalledWith(0, 0, "updated");
    rerender(<Grid columns={columns} rowCount={1} value={() => null} />);
    expect(screen.getByRole("gridcell").textContent).toBe("<null>");
  });
});

describe("multi-line database cells", () => {
  const columns = [{ name: "note", type: "text" }];
  const multi = "first line\nsecond line\r\nthird";

  it("shows line breaks as markers on one line", () => {
    render(<Grid columns={columns} rowCount={1} value={() => multi} />);
    expect(screen.getByRole("gridcell").textContent).toBe("first line↵second line↵third");
  });

  it.each([
    ["LF", "a\nb", "a\nb\nc"],
    ["CRLF, kept although the textarea uses LF", "a\r\nb", "a\r\nb\r\nc"],
  ])("edits a multi-line value (%s) in the multi-line editor and keeps its line breaks", (_, value, saved) => {
    const onEdit = vi.fn();
    render(<Grid columns={columns} rowCount={1} value={() => value} editable onEdit={onEdit} />);
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(editor.tagName).toBe("TEXTAREA");
    fireEvent.change(editor, { target: { value: "a\nb\nc" } });
    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    expect(onEdit).toHaveBeenCalledWith(0, 0, saved);
  });

  it("opens the multi-line editor with Shift+Enter, from the grid and from the inline editor", () => {
    const onEdit = vi.fn();
    render(<Grid columns={columns} rowCount={1} value={() => "one"} editable onEdit={onEdit} />);
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Enter", shiftKey: true });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).tagName).toBe("TEXTAREA");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.doubleClick(screen.getByRole("gridcell"));
    const inline = screen.getByRole("textbox");
    expect(inline.tagName).toBe("INPUT");
    fireEvent.change(inline, { target: { value: "one two" } });
    fireEvent.keyDown(inline, { key: "Enter", shiftKey: true });
    fireEvent.blur(inline);
    const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(editor.tagName).toBe("TEXTAREA");
    expect(editor.value).toBe("one two");
    expect(onEdit).not.toHaveBeenCalled();
  });
});
describe("JSON value editor (#2333)", () => {
  const json = '{"name":"Ada","tags":["math","code"]}';
  const pretty = JSON.stringify(JSON.parse(json), null, 2);
  const payload = [{ name: "payload", type: "jsonb" }];
  // CodeMirror renders each line in its own element: compare text without layout whitespace.
  const shown = (text: string) => text.replace(/\s+/g, "");

  /** The mounted CodeMirror view of the open editor. */
  const view = () => {
    const content = document.querySelector(".cm-content") as HTMLElement;
    return EditorView.findFromDOM(content)!;
  };
  const editDoc = (insert: string) => {
    const v = view();
    act(() => v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert } }));
  };
  const openWindow = () => {
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Enter", shiftKey: true });
  };

  it("opens the JSON window with Shift+Enter, pretty-printed, and applies edits to the grid", () => {
    const onEdit = vi.fn();
    render(<Grid columns={payload} rowCount={1} value={() => json} editable onEdit={onEdit} />);
    openWindow();
    expect(screen.getByRole("dialog")).toBeTruthy();
    // The code editor, not the plain textarea: a contenteditable div, pretty-printed.
    const editor = screen.getByRole("textbox", { name: "Edit payload" });
    expect(editor.tagName).toBe("DIV");
    expect(shown(editor.textContent ?? "")).toBe(shown(pretty));
    editDoc(pretty.replace('"Ada"', '"Grace"'));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onEdit).toHaveBeenCalledWith(0, 0, pretty.replace('"Ada"', '"Grace"'));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens SQL NULL without an error or a redundant pending edit", () => {
    const onEdit = vi.fn();
    render(<Grid columns={payload} rowCount={1} value={() => null} editable onEdit={onEdit} />);
    openWindow();
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set NULL" }));
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("keeps an edited inline draft when maximizing and applies it unchanged", () => {
    const onEdit = vi.fn();
    render(<Grid columns={payload} rowCount={1} value={() => json} editable onEdit={onEdit} />);
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    const input = screen.getByRole("textbox");
    const draft = '{"name": "Grace", "n":9007199254740993}';
    fireEvent.change(input, { target: { value: draft } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(view().state.doc.toString()).toBe(draft);
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onEdit).toHaveBeenCalledWith(0, 0, draft);
  });

  it("marks invalid JSON and blocks Apply until it parses", () => {
    const onEdit = vi.fn();
    render(<Grid columns={payload} rowCount={1} value={() => json} editable onEdit={onEdit} />);
    openWindow();
    const apply = () => screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
    expect(apply().disabled).toBe(true); // unchanged
    editDoc('{"broken": ');
    expect(apply().disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toMatch(/JSON/i);
    fireEvent.click(apply());
    expect(onEdit).not.toHaveBeenCalled();
    editDoc('{"ok": 1}');
    expect(apply().disabled).toBe(false);
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(apply());
    expect(onEdit).toHaveBeenCalledWith(0, 0, '{"ok": 1}');
  });

  it("allows plain text after JSON highlighting was inferred from text content", () => {
    const onEdit = vi.fn();
    render(
      <Grid columns={[{ name: "payload", type: "text" }]} rowCount={1} value={() => json} editable onEdit={onEdit} />,
    );
    openWindow();
    editDoc("plain text now");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onEdit).toHaveBeenCalledWith(0, 0, "plain text now");
  });

  it("keeps the compact value unchanged after opening, applying and closing", () => {
    const onEdit = vi.fn();
    render(<Grid columns={payload} rowCount={1} value={() => json} editable onEdit={onEdit} />);
    openWindow();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("reformats the edited text in the window", () => {
    render(<Grid columns={payload} rowCount={1} value={() => json} editable onEdit={vi.fn()} />);
    openWindow();
    editDoc('{"a":1}');
    fireEvent.click(screen.getByRole("button", { name: "Reformat" }));
    expect(shown(screen.getByRole("textbox", { name: "Edit payload" }).textContent ?? "")).toBe(
      shown('{\n  "a": 1\n}'),
    );
  });

  it("carries the panel draft into the window and keeps typed text on Apply", () => {
    const onEdit = vi.fn();
    render(
      <DataView
        columns={payload}
        rowCount={1}
        value={() => json}
        panel="value"
        onPanelChange={() => {}}
        editable
        onEdit={onEdit}
      />,
    );
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    const draft = '{"name": "Grace", "n": 9007199254740993}';
    editDoc(draft);
    fireEvent.click(screen.getByRole("button", { name: "Open in Window" }));
    const dialog = screen.getByRole("dialog");
    const content = dialog.querySelector<HTMLElement>(".cm-content")!;
    expect(EditorView.findFromDOM(content)!.state.doc.toString()).toBe(draft);
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    expect(onEdit).toHaveBeenCalledWith(0, 0, draft);
  });

  it("moves the Value panel below the grid and back, and remembers where", () => {
    const { unmount } = render(
      <DataView columns={payload} rowCount={1} value={() => json} panel="value" onPanelChange={() => {}} />,
    );
    const divider = () => screen.getByRole("separator", { name: "Resize value panel" });
    fireEvent.click(screen.getByRole("button", { name: "Move to Bottom" }));
    expect(divider().getAttribute("aria-orientation")).toBe("horizontal");
    expect(localStorage.getItem("openidea.database.panelPosition.v1")).toBe("bottom");
    unmount();
    render(<DataView columns={payload} rowCount={1} value={() => json} panel="value" onPanelChange={() => {}} />);
    expect(divider().getAttribute("aria-orientation")).toBe("horizontal");
    fireEvent.click(screen.getByRole("button", { name: "Move to Right" }));
    expect(divider().getAttribute("aria-orientation")).toBe("vertical");
    expect(localStorage.getItem("openidea.database.panelPosition.v1")).toBe("right");
  });

  it("does not reformat or apply a read-only Value panel", () => {
    const onEdit = vi.fn();
    render(
      <DataView
        columns={payload}
        rowCount={1}
        value={() => json}
        panel="value"
        onPanelChange={() => {}}
        onEdit={onEdit}
      />,
    );
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    expect((screen.getByRole("button", { name: "Reformat" }) as HTMLButtonElement).disabled).toBe(true);
    const v = view();
    act(() => v.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })));
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open in Window" }));
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("opens non-null cells of a read-only grid in a read-only viewer and ignores null cells", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const ddl = "CREATE TABLE analytics.events (\n  id UInt64\n) ENGINE = MergeTree";
    const cells = [json, ddl, null];
    const columns = [...payload, { name: "statement", type: "String" }, { name: "empty", type: "jsonb" }];
    render(<Grid columns={columns} rowCount={1} value={(_, c) => cells[c]!} />);
    const [jsonCell, textCell, nullCell] = screen.getAllByRole("gridcell");

    fireEvent.doubleClick(nullCell!);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.doubleClick(textCell!);
    const textDialog = within(screen.getByRole("dialog", { name: "Value of statement" }));
    const textbox = textDialog.getByRole("textbox", { name: "Value of statement" }) as HTMLTextAreaElement;
    expect(textbox.readOnly).toBe(true);
    expect(textbox.value).toBe(ddl);
    expect(textDialog.queryByRole("button", { name: "Apply" })).toBeNull();
    fireEvent.click(textDialog.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith(ddl);
    fireEvent.click(textDialog.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("grid"));

    fireEvent.mouseDown(textCell!, { button: 0 });
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    expect(screen.getByRole("dialog", { name: "Value of statement" })).toBeTruthy();
    // Escape in the value closes the viewer like Close.
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Value of statement" }), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("grid"));

    fireEvent.doubleClick(jsonCell!);
    const dialog = within(screen.getByRole("dialog"));
    expect(view().state.doc.toString()).toBe(pretty);
    expect(view().state.readOnly).toBe(true);
    for (const name of ["Apply", "Set NULL", "Reformat"]) expect(dialog.queryByRole("button", { name })).toBeNull();
    // The title bar and the footer both have one.
    fireEvent.click(dialog.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.mouseDown(jsonCell!, { button: 0 });
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Enter" });
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("reads a cut JSON value whole before showing it in a read-only grid", async () => {
    // The result keeps the whole value once it was read (cutCells.ts).
    let cell = json.slice(0, 9);
    const loadFull = async () => [(cell = json)];
    render(
      <Grid
        columns={payload}
        rowCount={1}
        value={() => cell}
        truncated={() => (cell === json ? null : json.length)}
        loadFull={loadFull}
      />,
    );
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    await waitFor(() => expect(view().state.doc.toString()).toBe(pretty));
  });

  it("reads a cut text value whole before showing it in a read-only grid", async () => {
    let cell = "x".repeat(100);
    const fullText = `${"CREATE TABLE demo (\n  id Int64\n)\n"}${"x".repeat(500)}`;
    const loadFull = vi.fn(async () => [(cell = fullText)]);
    render(
      <Grid
        columns={[{ name: "statement", type: "text" }]}
        rowCount={1}
        value={() => cell}
        truncated={() => (cell === fullText ? null : fullText.length)}
        loadFull={loadFull}
      />,
    );
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    expect(loadFull).toHaveBeenCalledExactlyOnceWith([{ row: 0, col: 0 }]);
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Value of statement" }) as HTMLTextAreaElement).value).toBe(fullText),
    );
  });

  it("treats blank text as invalid for typed JSON and restores the unchanged state when the original text is restored", () => {
    const onEdit = vi.fn();
    render(<Grid columns={payload} rowCount={1} value={() => json} editable onEdit={onEdit} />);
    openWindow();
    editDoc("");
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
    editDoc(pretty);
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("shows formatted JSON in the Value panel with Reformat, Open in Window and guarded Apply", () => {
    const onEdit = vi.fn();
    const columns = [
      { name: "id", type: "int4" },
      { name: "payload", type: "jsonb" },
    ];
    const data = [["1", json]];
    render(
      <DataView
        columns={columns}
        rowCount={1}
        value={(r, c) => data[r]![c]!}
        panel="value"
        onPanelChange={() => {}}
        editable
        onEdit={onEdit}
      />,
    );
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[1]!, { button: 0 });
    const editor = screen.getByRole("textbox", { name: "Value of payload" });
    expect(shown(editor.textContent ?? "")).toBe(shown(pretty));
    const apply = () => screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
    expect(apply().disabled).toBe(true);
    editDoc(pretty.replace('"Ada"', '"Grace"'));
    expect(apply().disabled).toBe(false);
    fireEvent.click(apply());
    expect(onEdit).toHaveBeenCalledWith(0, 1, pretty.replace('"Ada"', '"Grace"'));
    // The panel editor restarts on the committed value.
    expect(shown(editor.textContent ?? "")).toBe(shown(pretty.replace('"Ada"', '"Grace"')));
    // The same editor in a larger, resizable window.
    fireEvent.click(screen.getByRole("button", { name: "Open in Window" }));
    expect(screen.getByRole("dialog", { name: "Value of payload" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows a text value in the code editor of the Value panel, with Find and without Reformat (#11589)", async () => {
    const onEdit = vi.fn();
    const columns = [{ name: "note", type: "nvarchar" }];
    const data = [["first line\r\nsecond line"]];
    const disposeActions = installValueEditorActions();
    render(
      <DataView
        columns={columns}
        rowCount={1}
        value={(r, c) => data[r]![c]!}
        panel="value"
        onPanelChange={() => {}}
        editable
        onEdit={onEdit}
      />,
    );
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    const editor = screen.getByRole("textbox", { name: "Value of note" });
    expect(editor.tagName).toBe("DIV");
    expect(view().state.doc.toString()).toBe("first line\nsecond line");
    // Line endings the editor reads back as LF are not an edit.
    const apply = () => screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
    expect(apply().disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Reformat" })).toBeNull();

    act(() => editor.focus());
    // Find in the value applies; Reformat (a JSON action) doesn't.
    expect(getContext().dbJsonValueFocus).toBe(true);
    expect(getContext().dbJsonValueEditable).toBe(false);
    await act(() => executeAction("db.findInValue"));
    expect(screen.getByRole("search", { name: "Find in file" })).toBeTruthy();

    editDoc("first line\nthird line");
    fireEvent.click(apply());
    expect(onEdit).toHaveBeenCalledWith(0, 0, "first line\nthird line");
    disposeActions();
  });
});

describe("result grid search", () => {
  const columns = [
    { name: "city", type: "text" },
    { name: "n", type: "int" },
  ];
  const data = [
    ["Shanghai", "1"],
    ["Beijing", "2"],
    ["Shenzhen", "3"],
    ["Hangzhou", "4"],
  ];
  const value = (r: number, c: number) => data[r]?.[c] ?? null;

  it("opens the search bar on Ctrl+F and highlights the matches of the page", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <DataView
          columns={columns}
          rowCount={4}
          value={value}
          panel={null}
          onPanelChange={() => {}}
          searchOpen={open}
          onSearchOpenChange={setOpen}
        />
      );
    }
    render(<Harness />);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "f", ctrlKey: true });
    const input = screen.getByRole("textbox", { name: "Search in results" });
    fireEvent.change(input, { target: { value: "sh" } });
    const marked = () =>
      screen
        .getAllByRole("gridcell")
        .filter((c) => /cellMatch/.test(c.className))
        .map((c) => c.textContent);
    expect(marked()).toEqual(["Shanghai", "Shenzhen"]);
    expect(screen.getByText("1/2")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("2/2")).toBeTruthy();

    // Match Case: "sh" no longer matches "Sh…".
    fireEvent.click(screen.getByRole("button", { name: /Match Case/ }));
    expect(marked()).toEqual([]);
    expect(screen.getByText("0 results")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Match Case/ }));

    // Filter rows keeps only the rows with a match.
    fireEvent.click(screen.getByRole("checkbox", { name: "Filter rows" }));
    expect(screen.getAllByRole("row").length - 1).toBe(2);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(screen.getAllByRole("row").length - 1).toBe(4);
  });
});

describe("boolean cells (issue #2331, phase 1)", () => {
  const values = [null, "t", "f"];

  it("shows a checkbox on editable boolean cells and toggles it, writing the driver's literals", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[{ name: "ok", type: "boolean" }]}
        rowCount={3}
        value={(r) => values[r] ?? null}
        editable
        onEdit={onEdit}
        driver="postgres"
      />,
    );
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([false, true, false]);
    expect(boxes[0]!.indeterminate).toBe(true); // NULL
    expect(screen.getAllByRole("gridcell").map((c) => c.textContent)).toEqual(["<null>", "true", "false"]);
    fireEvent.click(boxes[2]!);
    expect(onEdit).toHaveBeenCalledWith(2, 0, "t");
    expect(onEdit).toHaveBeenCalledTimes(1); // the click toggles only, it doesn't open an editor
  });

  it("keeps read-only and deleted boolean cells as text without a checkbox", () => {
    render(<Grid columns={[{ name: "ok", type: "BOOL" }]} rowCount={1} value={() => "t"} driver="postgres" />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("gridcell").textContent).toBe("true");
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[{ name: "ok", type: "boolean" }]}
        rowCount={2}
        value={() => "f"}
        editable
        onEdit={onEdit}
        rowState={(r) => (r === 0 ? "deleted" : null)}
      />,
    );
    expect(screen.getAllByRole("checkbox").length).toBe(1);
  });

  it("copies a PostgreSQL boolean as shown and pastes it as the stored literal", () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[{ name: "ok", type: "boolean" }]}
        rowCount={3}
        value={(r) => values[r] ?? null}
        editable
        onEdit={onEdit}
        driver="postgres"
      />,
    );
    const grid = screen.getByRole("grid");
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[1]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.keyDown(grid, { key: "c", metaKey: true });
    expect(writeText).toHaveBeenCalledWith("true");
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[2]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.paste(grid, { clipboardData: { getData: () => "true" } });
    expect(onEdit.mock.calls).toEqual([[2, 0, "t"]]);
    onEdit.mockClear();
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[1]!, { button: 0 });
    fireEvent.mouseUp(window);
    // A spreadsheet turns the copied values into capitals.
    fireEvent.paste(grid, { clipboardData: { getData: () => "TRUE\nFALSE" } });
    expect(onEdit.mock.calls).toEqual([
      [1, 0, "t"],
      [2, 0, "f"],
    ]);
  });

  it("pastes the booleans of an INSERT into an added row as the stored literals", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[
          { name: "txt", type: "text" },
          { name: "ok", type: "boolean" },
        ]}
        rowCount={1}
        value={() => null}
        rowState={() => "inserted"}
        driver="postgres"
        pasteInsertTarget="flags"
        editable
        onEdit={onEdit}
      />,
    );
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[0]!, { button: 0 });
    fireEvent.mouseUp(window);
    const text = "INSERT INTO flags (txt, ok) VALUES ('true', 'true');";
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => text } });
    expect(onEdit.mock.calls).toEqual([
      [0, 0, "true"],
      [0, 1, "t"],
    ]);
  });

  it("edits a PostgreSQL boolean in the larger cell editor as shown and writes the stored literal", () => {
    const onEdit = vi.fn();
    const cells = ["f", "t"];
    render(
      <Grid
        columns={[{ name: "ok", type: "boolean" }]}
        rowCount={2}
        value={(r) => cells[r]!}
        editable
        onEdit={onEdit}
        driver="postgres"
      />,
    );
    const apply = (row: number, text?: string) => {
      fireEvent.mouseDown(screen.getAllByRole("gridcell")[row]!, { button: 0 });
      fireEvent.mouseUp(window);
      fireEvent.keyDown(screen.getByRole("grid"), { key: "Enter", shiftKey: true });
      const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
      const opened = editor.value;
      if (text !== undefined) fireEvent.change(editor, { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      return opened;
    };
    expect(apply(1)).toBe("true");
    expect(onEdit.mock.calls).toEqual([]); // applied as it was: no edit
    expect(apply(0, "true")).toBe("false");
    expect(onEdit.mock.calls).toEqual([[0, 0, "t"]]);
  });

  it("edits a PostgreSQL timestamp as shown and writes it as the server spells it", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[{ name: "created_at", type: "timestamp with time zone" }]}
        rowCount={2}
        // The second one is how older CockroachDB servers send it.
        value={(r) => ["2026-12-30 16:16:42.05828+00", "2026-12-30 16:16:42+00:00"][r]!}
        editable
        onEdit={onEdit}
        driver="postgres"
      />,
    );
    const edit = (row: number, text?: string) => {
      fireEvent.doubleClick(screen.getAllByRole("gridcell")[row]!);
      const editor = screen.getByRole("textbox") as HTMLInputElement;
      const opened = editor.value;
      if (text !== undefined) fireEvent.change(editor, { target: { value: text } });
      fireEvent.keyDown(editor, { key: "Enter" });
      return opened;
    };
    expect([edit(0), edit(1)]).toEqual(["2026-12-30 16:16:42.058280 +00:00", "2026-12-30 16:16:42.000000 +00:00"]);
    expect(onEdit.mock.calls).toEqual([]); // closed as they were: no edit
    edit(0, "2026-12-30 17:00:00.500000 +00:00");
    expect(onEdit.mock.calls).toEqual([[0, 0, "2026-12-30 17:00:00.5+00"]]);
  });

  it("finds, lists and edits a PostgreSQL boolean by the text its cell shows", () => {
    const onEdit = vi.fn();
    render(
      <DataView
        columns={[{ name: "ok", type: "boolean" }]}
        rowCount={3}
        value={(r) => values[r] ?? null}
        driver="postgres"
        editable
        onEdit={onEdit}
        panel="record"
        onPanelChange={() => {}}
        searchOpen
      />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Search in results" }), { target: { value: "true" } });
    expect(screen.getByText("1/1")).toBeTruthy();
    // The match is selected, so the Record panel shows its row.
    const field = screen.getByRole("textbox", { name: /^ok/ }) as HTMLInputElement;
    expect(field.value).toBe("true");
    fireEvent.change(field, { target: { value: "t" } });
    fireEvent.blur(field);
    expect(field.value).toBe("true");
    expect(onEdit.mock.calls).toEqual([]);
    fireEvent.change(field, { target: { value: "false" } });
    fireEvent.blur(field);
    expect(onEdit.mock.calls).toEqual([[1, 0, "f"]]);

    fireEvent.click(screen.getByRole("button", { name: "Filter ok" }));
    const popup = screen.getByRole("dialog", { name: "Local filter of ok" });
    fireEvent.click(within(popup).getByRole("checkbox", { name: "false" }));
    expect(screen.getAllByRole("gridcell").map((c) => c.textContent)).toEqual(["false"]);
  });

  it("toggles the lead boolean cell with Space", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[{ name: "ok", type: "boolean" }]}
        rowCount={3}
        value={(r) => values[r] ?? null}
        editable
        onEdit={onEdit}
        driver="postgres"
      />,
    );
    // NULL flips to true, false flips back to true.
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[0]!, { button: 0 });
    fireEvent.keyDown(screen.getByRole("grid"), { key: " ", code: "Space" });
    expect(onEdit).toHaveBeenCalledWith(0, 0, "t");
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[2]!, { button: 0 });
    fireEvent.keyDown(screen.getByRole("grid"), { key: " ", code: "Space" });
    expect(onEdit).toHaveBeenCalledWith(2, 0, "t");
    expect(onEdit).toHaveBeenCalledTimes(2);
  });

  it("edits a boolean cell in a true / false / NULL drop-down", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[{ name: "ok", type: "boolean" }]}
        rowCount={1}
        value={() => "f"}
        editable
        onEdit={onEdit}
        driver="postgres"
      />,
    );
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    const select = screen.getByRole("listbox", { name: "Edit ok" });
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["true", "false", "NULL"]);
    fireEvent.keyDown(select, { key: "Escape" });
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    fireEvent.click(screen.getByRole("option", { name: "NULL" }));
    expect(onEdit).toHaveBeenCalledWith(0, 0, null);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("omits the NULL option for a NOT NULL boolean column", () => {
    render(
      <Grid
        columns={[{ name: "ok", type: "tinyint(1)", nullable: false }]}
        rowCount={1}
        value={() => "0"}
        editable
        onEdit={vi.fn()}
        driver="mysql"
      />,
    );
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    const select = screen.getByRole("listbox", { name: "Edit ok" });
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["true", "false"]);
  });
});

describe("enum cells (issue #2331, phase 1)", () => {
  it("offers the type's values in a drop-down and commits the pick", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[{ name: "mood", type: "enum('sad','ok','happy')" }]}
        rowCount={1}
        value={() => "sad"}
        editable
        onEdit={onEdit}
      />,
    );
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    const select = screen.getByRole("listbox", { name: "Edit mood" });
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["sad", "ok", "happy", "NULL"]);
    expect(screen.getByRole("option", { name: "sad" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("option", { name: "happy" }));
    expect(onEdit).toHaveBeenCalledWith(0, 0, "happy");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps a value the drop-down doesn't know selectable and prefers explicit enumValues", () => {
    const onEdit = vi.fn();
    render(
      <Grid
        columns={[{ name: "mood", type: "mood", enumValues: ["calm", "angry"] }]}
        rowCount={1}
        value={() => "moody"}
        editable
        onEdit={onEdit}
      />,
    );
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    const select = screen.getByRole("listbox", { name: "Edit mood" });
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["moody", "calm", "angry", "NULL"]);
    expect(screen.getByRole("option", { name: "moody" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(select, { key: "Escape" });
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("falls back to the text editor for a value-less type", () => {
    render(
      <Grid columns={[{ name: "mood", type: "mood" }]} rowCount={1} value={() => "ok"} editable onEdit={vi.fn()} />,
    );
    fireEvent.doubleClick(screen.getByRole("gridcell"));
    expect(screen.getByRole("textbox").tagName).toBe("INPUT");
  });
});

describe("Set NULL / Set DEFAULT (issue #2331, phase 1)", () => {
  const columns = [
    { name: "a", type: "text", default: "'x'::text" },
    { name: "b", type: "int", nullable: false },
    { name: "c", type: "text", default: "now()" },
  ];

  it("keeps the invoking grid available to a popup using its captured focus context", async () => {
    const onEdit = vi.fn();
    render(
      <>
        <Grid columns={[columns[0]!]} rowCount={1} value={() => "old"} editable onEdit={onEdit} />
        <div role="dialog">
          <input aria-label="Action query" />
        </div>
        <button>Outside the grid</button>
      </>,
    );
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    const source = { ...getContext() };
    const action = getAction("db.setCellNull")!;
    expect(isActionEnabled(action, source)).toBe(true);

    act(() => screen.getByLabelText("Action query").focus());
    expect(isActionEnabled(action)).toBe(false);
    expect(isActionEnabled(action, source)).toBe(true);
    act(() => screen.getByRole("grid").focus());
    await act(() => executeAction(action.id));
    expect(onEdit).toHaveBeenCalledWith(0, 0, null);

    act(() => screen.getByRole("button", { name: "Outside the grid" }).focus());
    expect(isActionEnabled(action, source)).toBe(false);
  });

  it("sets NULL on the selection from the context menu and ⌥⌘N, skipping NOT NULL columns", async () => {
    const onEdit = vi.fn();
    render(
      <>
        <Grid columns={columns} rowCount={1} value={() => "old"} editable onEdit={onEdit} />
        <ContextMenuHost />
      </>,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    // ⌘⌫ is Delete Rows in the table editor, not Set NULL.
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Backspace", metaKey: true });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("grid"), { key: "n", code: "KeyN", metaKey: true, altKey: true });
    expect(onEdit).toHaveBeenCalledTimes(1); // only column a; b is NOT NULL
    expect(onEdit).toHaveBeenCalledWith(0, 0, null);

    fireEvent.mouseDown(cells[1]!, { button: 0 }); // column b, NOT NULL
    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    const entry = screen.getByRole("menuitem", { name: /Set NULL/ });
    expect(entry.getAttribute("aria-disabled")).toBe("true");
    await act(async () => void fireEvent.click(entry));
    expect(onEdit).toHaveBeenCalledTimes(1); // the disabled item changes nothing
  });

  const selectSeparateRows = () => {
    const rows = screen.getAllByRole("row");
    fireEvent.mouseDown(rows[1]!.firstElementChild!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(rows[3]!.firstElementChild!, { button: 0, metaKey: true });
    fireEvent.mouseUp(window);
  };

  it.each([
    [false, null],
    [true, "x"],
  ] as const)("edits separate selected rows with Set NULL / Set DEFAULT (shift: %s)", (shiftKey, value) => {
    const onEdit = vi.fn();
    render(<Grid columns={[columns[0]!]} rowCount={3} value={() => "old"} editable onEdit={onEdit} />);
    selectSeparateRows();
    fireEvent.keyDown(
      screen.getByRole("grid"),
      shiftKey
        ? { key: "Backspace", metaKey: true, shiftKey }
        : { key: "n", code: "KeyN", metaKey: true, altKey: true },
    );
    expect(onEdit.mock.calls).toEqual([
      [0, 0, value],
      [2, 0, value],
    ]);
  });

  it("keeps additional rows whole when Shift narrows the lead selection", () => {
    const onEdit = vi.fn();
    render(<Grid columns={[columns[0]!, columns[2]!]} rowCount={3} value={() => "old"} editable onEdit={onEdit} />);
    selectSeparateRows();
    fireEvent.keyDown(screen.getByRole("grid"), { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(screen.getByRole("grid"), { key: "n", code: "KeyN", metaKey: true, altKey: true });
    expect(onEdit.mock.calls).toEqual([
      [0, 0, null],
      [0, 1, null],
      [2, 0, null],
    ]);
  });

  it("checks defaults on earlier selected rows even when the lead row is new", () => {
    render(
      <Grid
        columns={[columns[2]!]}
        rowCount={3}
        value={() => "old"}
        editable
        onEdit={vi.fn()}
        onResetCell={vi.fn()}
        rowState={(r) => (r === 2 ? "inserted" : null)}
      />,
    );
    selectSeparateRows();
    expect(isActionEnabled(getAction("db.setCellDefault")!)).toBe(false);
  });

  it("leaves Set NULL and Set DEFAULT out of a plain-text grid's menu (a CSV file)", () => {
    render(
      <>
        <Grid columns={[columns[0]!]} rowCount={1} value={() => "old"} editable plainText onEdit={vi.fn()} />
        <ContextMenuHost />
      </>,
    );
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    expect(screen.getByRole("menuitem", { name: /Edit Cell/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Set NULL/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Set DEFAULT/ })).toBeNull();
  });

  it("sets DEFAULT from the context menu and ⇧⌘⌫: literals, added rows, never expressions", async () => {
    const onEdit = vi.fn();
    const onResetCell = vi.fn();
    render(
      <>
        <Grid
          columns={columns}
          rowCount={2}
          value={() => "old"}
          editable
          onEdit={onEdit}
          rowState={(r) => (r === 1 ? "inserted" : null)}
          onResetCell={onResetCell}
        />
        <ContextMenuHost />
      </>,
    );
    const cells = screen.getAllByRole("gridcell");
    // Row 1 is an added row: its cells drop their value so the DB default applies.
    fireEvent.mouseDown(cells[4]!, { button: 0 }); // row 1, column b (no default of its own)
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Backspace", metaKey: true, shiftKey: true });
    expect(onResetCell).toHaveBeenCalledWith(1, 1);
    expect(onEdit).not.toHaveBeenCalled();

    // Row 0: column a's default is a literal; column c's is an expression and stays.
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: /Set DEFAULT/ })));
    expect(onEdit).toHaveBeenCalledWith(0, 0, "x");
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it("disables Set DEFAULT when no selected column has a usable default", async () => {
    const onEdit = vi.fn();
    render(
      <>
        <Grid columns={[columns[2]!]} rowCount={1} value={() => "old"} editable onEdit={onEdit} />
        <ContextMenuHost />
      </>,
    );
    fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    const entry = screen.getByRole("menuitem", { name: /Set DEFAULT/ });
    expect(entry.getAttribute("aria-disabled")).toBe("true");
    await act(async () => void fireEvent.click(entry));
    expect(onEdit).not.toHaveBeenCalled();
  });
});

describe("Copy Aggregation Result", () => {
  const amounts = [["10"], ["2.5"], [null]];
  const renderAmounts = () =>
    render(
      <>
        <Grid columns={[{ name: "amount", type: "numeric" }]} rowCount={3} value={(r, c) => amounts[r]![c]!} />
        <ContextMenuHost />
      </>,
    );
  const selectAll = () => {
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[2]!);
    fireEvent.mouseUp(window);
  };

  it.each([
    ["intellij-macos", { metaKey: true }],
    ["intellij-windows", { ctrlKey: true }],
  ] as const)("copies the selection's Sum with %s's Copy Paths shortcut", (preset, modifiers) => {
    useKeymap.setState({ preset, overrides: {} });
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderAmounts();
    selectAll();
    fireEvent.keyDown(screen.getByRole("grid"), { key: "C", code: "KeyC", shiftKey: true, ...modifiers });
    expect(writeText).toHaveBeenCalledWith("12.5");
  });

  it("copies the Count of text, and offers only the aggregates the selection has", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <>
        <Grid columns={[{ name: "city", type: "text" }]} rowCount={2} value={(r) => ["Oslo", "Lima"][r]!} />
        <ContextMenuHost />
      </>,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[1]!);
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "C", code: "KeyC", shiftKey: true, metaKey: true });
    expect(writeText).toHaveBeenLastCalledWith("2");

    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: /Copy Aggregation Result/ })));
    const names = screen.getAllByRole("menuitem").map((m) => m.textContent ?? "");
    expect(names.some((n) => n.startsWith("Min: Lima"))).toBe(true);
    expect(names.some((n) => n.startsWith("Sum"))).toBe(false);
  });

  it("copies the aggregate picked in the context menu as the Aggregates panel shows it", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderAmounts();
    selectAll();
    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: /Copy Aggregation Result/ })));
    await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: /^Avg: / })));
    expect(writeText).toHaveBeenCalledWith("6.25");
  });
});

describe("cell action routing", () => {
  it.each(["intellij-macos", "vscode-macos", "intellij-windows"] as const)(
    "uses %s bindings and leaves text editing alone",
    (preset) => {
      useKeymap.setState({ preset, overrides: {} });
      const onEdit = vi.fn();
      render(
        <Grid
          columns={[{ name: "text", type: "text", default: "'reset'" }]}
          rowCount={1}
          value={() => "words"}
          editable
          onEdit={onEdit}
        />,
      );
      const cell = screen.getByRole("gridcell");
      fireEvent.mouseDown(cell, { button: 0 });
      const modifiers = preset === "intellij-windows" ? { ctrlKey: true } : { metaKey: true };
      const setNull =
        preset === "intellij-macos"
          ? { key: "n", code: "KeyN", metaKey: true, altKey: true }
          : { key: "Backspace", ...modifiers };
      fireEvent.keyDown(screen.getByRole("grid"), setNull);
      expect(onEdit).toHaveBeenLastCalledWith(0, 0, null);
      fireEvent.keyDown(screen.getByRole("grid"), { key: "Backspace", shiftKey: true, ...modifiers });
      expect(onEdit).toHaveBeenLastCalledWith(0, 0, "reset");
      onEdit.mockClear();
      fireEvent.doubleClick(cell);
      const input = screen.getByRole("textbox");
      expect(fireEvent.keyDown(input, { key: "Backspace", ...modifiers })).toBe(true);
      expect(fireEvent.keyDown(input, { key: " ", code: "Space" })).toBe(true);
      expect(onEdit).not.toHaveBeenCalled();
    },
  );

  it("disables DEFAULT for a mixed literal/expression range without partially applying it", () => {
    const onEdit = vi.fn();
    render(
      <>
        <Grid
          columns={[
            { name: "a", type: "text", default: "'x'" },
            { name: "b", type: "text", default: "now()" },
          ]}
          rowCount={1}
          value={() => "old"}
          editable
          onEdit={onEdit}
        />
        <ContextMenuHost />
      </>,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[1]!);
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Backspace", metaKey: true, shiftKey: true });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByRole("grid"));
    expect(screen.getByRole("menuitem", { name: /Set DEFAULT/ })).toHaveAttribute("aria-disabled", "true");
  });

  it("refreshes boolean metadata when columns arrive with unchanged names", () => {
    const onEdit = vi.fn();
    const props = { rowCount: 1, value: () => "0", editable: true, onEdit, driver: "sqlite" as const };
    const { rerender } = render(<Grid {...props} columns={[{ name: "enabled", type: "unknown" }]} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    rerender(<Grid {...props} columns={[{ name: "enabled", type: "boolean" }]} />);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(onEdit).toHaveBeenCalledWith(0, 0, "1");
  });
});

it.each([
  ["postgres", "boolean", "t", "f"],
  ["sqlite", "boolean", "1", "0"],
  ["mysql", "tinyint(1)", "1", "0"],
  ["sqlServer", "bit", "true", "false"],
] as const)("toggles and resets %s booleans using its rendered literals", (driver, type, t, f) => {
  const onEdit = vi.fn();
  render(
    <Grid
      columns={[{ name: "enabled", type, default: "((1))" }]}
      rowCount={1}
      value={() => f}
      editable
      onEdit={onEdit}
      driver={driver}
    />,
  );
  fireEvent.mouseDown(screen.getByRole("gridcell"), { button: 0 });
  fireEvent.keyDown(screen.getByRole("grid"), { key: " ", code: "Space" });
  expect(onEdit).toHaveBeenLastCalledWith(0, 0, t);
  fireEvent.keyDown(screen.getByRole("grid"), { key: "Backspace", metaKey: true, shiftKey: true });
  expect(onEdit).toHaveBeenLastCalledWith(0, 0, t);
});

it.each(["Escape", "Enter"])("%s closes the inline text editor without a second blur commit", (key) => {
  const onEdit = vi.fn();
  render(
    <Grid columns={[{ name: "state", type: "text" }]} rowCount={1} value={() => "old"} editable onEdit={onEdit} />,
  );
  fireEvent.doubleClick(screen.getByRole("gridcell"));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "changed" } });
  fireEvent.keyDown(input, { key });
  expect(screen.queryByRole("textbox")).toBeNull();
  if (key === "Escape") expect(onEdit).not.toHaveBeenCalled();
  else expect(onEdit).toHaveBeenCalledExactlyOnceWith(0, 0, "changed");
});

describe("local filter (#6022)", () => {
  const columns = [
    { name: "city", type: "text" },
    { name: "type", type: "int" },
  ];
  const data = [
    ["Shanghai", "1"],
    ["Beijing", "2"],
    ["Shenzhen", "2"],
    ["Hangzhou", "3"],
  ];
  const value = (r: number, c: number) => data[r]?.[c] ?? null;
  const cities = () =>
    screen
      .getAllByRole("gridcell")
      .map((c) => c.textContent)
      .filter((t) => /^[A-Z]/.test(t ?? ""));

  it("starts with no value checked and keeps only the rows of the checked values (DataGrip)", () => {
    render(<DataView columns={columns} rowCount={4} value={value} panel={null} onPanelChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Filter type" }));
    const popup = screen.getByRole("dialog", { name: "Local filter of type" });
    const box = (name: string) => within(popup).getByRole("checkbox", { name });
    expect(
      within(popup)
        .getAllByRole("checkbox")
        .every((b) => !(b as HTMLInputElement).checked),
    ).toBe(true);

    fireEvent.change(within(popup).getByRole("textbox", { name: "Search values" }), { target: { value: "2" } });
    fireEvent.click(box("2"));
    expect(cities()).toEqual(["Beijing", "Shenzhen"]);

    fireEvent.change(within(popup).getByRole("textbox", { name: "Search values" }), { target: { value: "" } });
    fireEvent.click(box("3"));
    expect(cities()).toEqual(["Beijing", "Shenzhen", "Hangzhou"]);

    // Unchecking every value removes the filter.
    fireEvent.click(box("2"));
    fireEvent.click(box("3"));
    expect(cities()).toEqual(["Shanghai", "Beijing", "Shenzhen", "Hangzhou"]);
  });
});

describe("the data view's context menu (DataGrip)", () => {
  const columns = [
    { name: "id", type: "int" },
    { name: "city", type: "text" },
  ];
  const data = [
    ["1", "Shanghai"],
    ["2", "Beijing"],
  ];
  const value = (r: number, c: number) => data[r]?.[c] ?? null;

  it("toggles the side panels, switches the extractor and exports the whole table to the clipboard", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onPanelChange = vi.fn();
    const onExtractor = vi.fn();
    const table = () => ({ columns, rows: data, table: "cities", driver: "postgres" as const });
    const { rerender } = render(
      <>
        <DataView
          columns={columns}
          rowCount={2}
          value={value}
          panel="value"
          onPanelChange={onPanelChange}
          extractor={{ value: "csv", onChange: onExtractor, table }}
        />
        <ContextMenuHost />
      </>,
    );
    const open = () => {
      fireEvent.mouseDown(screen.getAllByRole("gridcell")[0]!, { button: 0 });
      fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    };
    open();
    expect(screen.getByRole("menuitemcheckbox", { name: /Open in Value Editor/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Show Record View/ }));
    expect(onPanelChange).toHaveBeenLastCalledWith("record");
    open();
    // The shown panel's entry hides it.
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Open in Value Editor/ }));
    expect(onPanelChange).toHaveBeenLastCalledWith(null);

    open();
    await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: /Export Table to Clipboard/ })));
    expect(writeText).toHaveBeenCalledWith(exportData("csv", table()));

    open();
    fireEvent.click(screen.getByRole("menuitem", { name: /Data Extractor/ }));
    expect(screen.getByRole("menuitemcheckbox", { name: /^CSV$/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /SQL Inserts/ }));
    expect(onExtractor).toHaveBeenCalledWith("sql");

    // Without an extractor (a view with no toolbar one) only the panels are offered.
    rerender(
      <>
        <DataView columns={columns} rowCount={2} value={value} panel={null} onPanelChange={onPanelChange} />
        <ContextMenuHost />
      </>,
    );
    open();
    expect(screen.queryByRole("menuitem", { name: /Export Table to Clipboard/ })).toBeNull();
    expect(screen.getByRole("menuitemcheckbox", { name: /Show Aggregate View/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it.each([
    ["sqlUpdates", "UPDATE cities SET city = 'Edited' WHERE id = 2;"],
    ["sqlDeletes", "DELETE FROM cities WHERE id = 2;"],
    ["where", "WHERE id = 2 AND city = 'Beijing'"],
    ["sql", "INSERT INTO cities (id, city) VALUES (1, 'Edited');"],
  ] as const)("uses the stored row identity for %s with a pending key edit", async (format, expected) => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const keyed = [{ ...columns[0]!, primaryKey: true }, columns[1]!];
    const table = () => ({ columns: keyed, rows: data, table: "cities", driver: "postgres" as const });
    render(
      <DataView
        columns={keyed}
        rowCount={2}
        value={(_, col) => (col ? "Edited" : "1")}
        panel={null}
        onPanelChange={() => {}}
        extractor={{ value: format, onChange: () => {}, table }}
      />,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[2]!, { button: 0 });
    fireEvent.mouseEnter(cells[3]!);
    fireEvent.mouseUp(window);
    await act(async () => fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true }));
    expect(writeText).toHaveBeenCalledWith(expected);
  });

  it.each(["where", "sqlUpdates", "sqlDeletes"] as const)(
    "does not copy %s for uncommitted inserts",
    async (format) => {
      const writeText = vi.fn();
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const message = vi.spyOn(console, "info").mockImplementation(() => {});
      const table = () => ({ columns, rows: [], table: "cities", driver: "postgres" as const });
      render(
        <DataView
          columns={columns}
          rowCount={1}
          value={value}
          panel={null}
          onPanelChange={() => {}}
          extractor={{ value: format, onChange: () => {}, table }}
        />,
      );
      fireEvent.mouseDown(screen.getAllByRole("gridcell")[0]!, { button: 0 });
      fireEvent.mouseUp(window);
      await act(async () => fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true }));
      expect(writeText).not.toHaveBeenCalled();
      expect(message).toHaveBeenCalledWith(expect.stringContaining("unsaved new rows"));
      message.mockRestore();
    },
  );

  it("distinguishes selected cells from whole rows in the copy menu (#6143)", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const keyed = [{ ...columns[0]!, primaryKey: true }, columns[1]!];
    const table = () => ({ columns: keyed, rows: data, table: "cities", driver: "postgres" as const });
    render(
      <>
        <DataView
          columns={keyed}
          rowCount={2}
          value={value}
          panel={null}
          onPanelChange={() => {}}
          extractor={{ value: "csv", onChange: () => {}, table }}
        />
        <ContextMenuHost />
      </>,
    );
    // Only the second row's city cell: the statements still cover its whole row.
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[3]!, { button: 0 });
    const copyAs = async (entry: string, submenu = true) => {
      writeText.mockClear();
      fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
      if (submenu) fireEvent.click(screen.getByRole("menuitem", { name: /^Copy as/ }));
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: new RegExp(`^${entry}`) })));
      return writeText.mock.lastCall?.[0];
    };
    expect(await copyAs("SQL INSERT")).toBe("INSERT INTO cities (id, city) VALUES (2, 'Beijing');");
    expect(await copyAs("SQL UPDATE")).toBe("UPDATE cities SET city = 'Beijing' WHERE id = 2;");
    expect(await copyAs("SQL DELETE")).toBe("DELETE FROM cities WHERE id = 2;");
    expect(await copyAs("Where Clause")).toBe("WHERE city = 'Beijing'");
    expect(await copyAs("JSON")).toBe('[\n  {\n    "city": "Beijing"\n  }\n]');
    expect(await copyAs("Copy with Header", false)).toBe("city\nBeijing");
    expect(await copyAs("Copy Rows as TSV", false)).toBe("id\tcity\n2\tBeijing");
    expect(await copyAs("Copy Rows as CSV", false)).toBe("id,city\r\n2,Beijing");
    expect(await copyAs("TSV with header")).toBe("city\nBeijing");
    expect(await copyAs("CSV with header")).toBe("city\r\nBeijing");
  });

  it.each([
    ["sql", "INSERT INTO cities (id, city) VALUES (2, 'Beijing');"],
    ["sqlMultirow", "INSERT INTO cities (id, city)\nVALUES  (2, 'Beijing');"],
    ["sqlUpdates", "UPDATE cities SET city = 'Beijing' WHERE id = 2;"],
    ["sqlDeletes", "DELETE FROM cities WHERE id = 2;"],
  ] as const)("copies selected rows with the %s extractor on plain ⌘C", async (format, expected) => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const keyed = [{ ...columns[0]!, primaryKey: true }, columns[1]!];
    const table = () => ({ columns: keyed, rows: data, table: "cities", driver: "postgres" as const });
    render(
      <DataView
        columns={keyed}
        rowCount={2}
        value={value}
        panel={null}
        onPanelChange={() => {}}
        extractor={{ value: format, onChange: () => {}, table }}
      />,
    );
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[3]!, { button: 0 });
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("grid"), { key: "c", metaKey: true });
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it("writes WHERE from selected column values on plain ⌘C", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const keyed = [{ ...columns[0]!, primaryKey: true }, columns[1]!];
    const table = () => ({ columns: keyed, rows: data, table: "cities", driver: "postgres" as const });
    render(
      <DataView
        columns={keyed}
        rowCount={2}
        value={value}
        panel={null}
        onPanelChange={() => {}}
        extractor={{ value: "where", onChange: () => {}, table }}
      />,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[1]!, { button: 0 });
    fireEvent.mouseEnter(cells[3]!);
    fireEvent.mouseUp(window);
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("grid"), { key: "c", metaKey: true });
    });
    expect(writeText).toHaveBeenLastCalledWith("WHERE city IN ('Shanghai', 'Beijing')");

    writeText.mockClear();
    fireEvent.mouseDown(cells[3]!, { button: 0 });
    fireEvent.mouseUp(window);
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("grid"), { key: "c", metaKey: true });
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("WHERE city = 'Beijing'");
  });

  it.each([
    ["sql", "INSERT INTO cities (id, city) VALUES (2, 'Beijing');"],
    ["sqlUpdates", "UPDATE cities SET city = 'Beijing' WHERE id = 2;"],
    ["sqlDeletes", "DELETE FROM cities WHERE id = 2;"],
    ["where", "WHERE city = 'Beijing'"],
  ] as const)(
    "copies selected cells with the %s extractor from the context menu Copy item",
    async (format, expected) => {
      const writeText = vi.fn((_text: string) => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const keyed = [{ ...columns[0]!, primaryKey: true }, columns[1]!];
      const table = () => ({ columns: keyed, rows: data, table: "cities", driver: "postgres" as const });
      render(
        <>
          <DataView
            columns={keyed}
            rowCount={2}
            value={value}
            panel={null}
            onPanelChange={() => {}}
            extractor={{ value: format, onChange: () => {}, table }}
          />
          <ContextMenuHost />
        </>,
      );
      fireEvent.mouseDown(screen.getAllByRole("gridcell")[3]!, { button: 0 });
      fireEvent.mouseUp(window);
      fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
      await act(
        async () =>
          void fireEvent.click(screen.getByRole("menuitem", { name: /^Copy\b(?! as| with| Rows| Aggregation)/ })),
      );
      expect(writeText).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  it("writes WHERE across multiple selected cells from the context menu Copy item", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const keyed = [{ ...columns[0]!, primaryKey: true }, columns[1]!];
    const table = () => ({ columns: keyed, rows: data, table: "cities", driver: "postgres" as const });
    render(
      <>
        <DataView
          columns={keyed}
          rowCount={2}
          value={value}
          panel={null}
          onPanelChange={() => {}}
          extractor={{ value: "where", onChange: () => {}, table }}
        />
        <ContextMenuHost />
      </>,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[1]!, { button: 0 });
    fireEvent.mouseEnter(cells[3]!);
    fireEvent.mouseUp(window);
    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("menuitem", { name: /^Copy\b(?! as| with| Rows| Aggregation)/ })),
    );
    expect(writeText).toHaveBeenCalledExactlyOnceWith("WHERE city IN ('Shanghai', 'Beijing')");
  });

  it.each([
    ["json", '[\n  {\n    "city": "Beijing"\n  }\n]'],
    ["markdown", "| city |\n| --- |\n| Beijing |"],
    ["csvHeader", "city\r\nBeijing"],
    ["tsvHeader", "city\nBeijing"],
    ["semicolon", "Beijing\n"],
    ["html", "<table>\n<thead><tr><th>city</th></tr></thead>\n<tbody>\n<tr><td>Beijing</td></tr>\n</tbody>\n</table>"],
  ] as const)("copies only selected cells as %s on Ctrl+C", async (format, expected) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const table = vi.fn(() => ({ columns, rows: data, table: "cities", driver: "postgres" as const }));
    render(
      <DataView
        columns={columns}
        rowCount={2}
        value={value}
        panel={null}
        onPanelChange={() => {}}
        extractor={{ value: format, onChange: () => {}, table }}
      />,
    );
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[3]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true });
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(expected));
    expect(table).not.toHaveBeenCalled();
  });

  it("says so when a copy is longer than a text can be", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const previousNotifications = notifications();
    const notify = vi.fn();
    provideNotificationService({ notify });
    // One text of 64 MiB in nine rows: more than the 512 MiB the engine can put in one string.
    const note = "x".repeat(2 ** 26);
    render(
      <DataView
        columns={[{ name: "note", type: "text" }]}
        rowCount={9}
        value={() => note}
        panel={null}
        onPanelChange={() => {}}
        extractor={{ value: "pretty", onChange: () => {}, table: () => null }}
      />,
    );
    fireEvent.keyDown(screen.getByRole("grid"), { key: "a", ctrlKey: true });
    await act(async () => fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true }));
    expect(notify.mock.calls).toEqual([
      [{ level: "error", title: "Cannot export data", body: "Invalid string length" }],
    ]);
    expect(writeText).not.toHaveBeenCalled();
    provideNotificationService(previousNotifications);
  });

  it("keeps the clipboard and says why when two columns to copy as an INSERT share a name", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const previousNotifications = notifications();
    const notify = vi.fn();
    provideNotificationService({ notify });
    const joined = [
      { name: "name", type: "text" },
      { name: "name", type: "text" },
    ];
    render(
      <DataView
        columns={joined}
        rowCount={2}
        value={value}
        panel={null}
        onPanelChange={() => {}}
        extractor={{
          value: "sql",
          onChange: () => {},
          table: () => ({ columns: joined, rows: data, table: "cities", driver: "sqlite" }),
        }}
      />,
    );
    fireEvent.keyDown(screen.getByRole("grid"), { key: "a", ctrlKey: true });
    await act(async () => fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true }));
    expect(notify.mock.calls).toEqual([
      [
        {
          level: "error",
          title: "Cannot export data",
          body: "More than one column is named 'name', and an INSERT sets a column only once. Rename them in the query with AS.",
        },
      ],
    ]);
    expect(writeText).not.toHaveBeenCalled();
    provideNotificationService(previousNotifications);
  });

  it("names the grid's row when a cell to copy cannot be written as XML", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const previousNotifications = notifications();
    const notify = vi.fn();
    provideNotificationService({ notify });
    const notes = ["one", "a\u0001b"];
    render(
      <DataView
        columns={[{ name: "note", type: "text" }]}
        rowCount={2}
        value={(row) => notes[row]!}
        firstRowNumber={501}
        panel={null}
        onPanelChange={() => {}}
        extractor={{ value: "xml", onChange: () => {}, table: () => null }}
      />,
    );
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[1]!, { button: 0 });
    fireEvent.mouseUp(window);
    await act(async () => fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true }));
    expect(notify.mock.calls).toEqual([
      [
        {
          level: "error",
          title: "Cannot export data",
          body: "Row 502, column 'note' holds a character that XML cannot contain (U+0001).",
        },
      ],
    ]);
    expect(writeText).not.toHaveBeenCalled();
    provideNotificationService(previousNotifications);
  });

  it("keeps non-SQL extractors working from the context menu Copy item", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const table = () => ({ columns, rows: data, table: "cities", driver: "postgres" as const });
    render(
      <>
        <DataView
          columns={columns}
          rowCount={2}
          value={value}
          panel={null}
          onPanelChange={() => {}}
          extractor={{ value: "csv", onChange: () => {}, table }}
        />
        <ContextMenuHost />
      </>,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[1]!);
    fireEvent.mouseUp(window);
    fireEvent.contextMenu(screen.getByRole("grid"), { clientX: 5, clientY: 5 });
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("menuitem", { name: /^Copy\b(?! as| with| Rows| Aggregation)/ })),
    );
    expect(writeText).toHaveBeenCalledExactlyOnceWith("1,Shanghai");
  });
});

describe("revealing a cell", () => {
  it("selects the cell a navigation asks for, each request once", () => {
    const rows = [
      ["Alice", "London"],
      ["Bob", "Tokyo"],
      ["Charlie", "Paris"],
    ];
    const props = {
      columns: [
        { name: "name", type: "" },
        { name: "city", type: "" },
      ],
      rowCount: rows.length,
      value: (r: number, c: number) => rows[r]![c]!,
      panel: null,
      onPanelChange: () => {},
    };
    const selected = () =>
      screen
        .getAllByRole("gridcell")
        .filter((c) => c.getAttribute("aria-selected") === "true")
        .map((c) => c.textContent);
    const { rerender } = render(<DataView {...props} revealCell={null} />);
    expect(selected()).toEqual([]);
    rerender(<DataView {...props} revealCell={{ row: 1, col: 1 }} />);
    expect(selected()).toEqual(["Tokyo"]);
    fireEvent.mouseDown(
      screen.getAllByRole("gridcell").find((c) => c.textContent === "Alice")!,
      { button: 0 },
    );
    expect(selected()).toEqual(["Alice"]);
    rerender(<DataView {...props} revealCell={{ row: 2, col: 1 }} />);
    expect(selected()).toEqual(["Paris"]);
  });
});

describe("revealing a column", () => {
  it("selects the column a grid opens at once its columns are measured, and keeps it on focus", () => {
    const props = {
      columns: [
        { name: "name", type: "" },
        { name: "city", type: "" },
      ],
      rowCount: 2,
      value: (r: number, c: number) =>
        [
          ["Alice", "London"],
          ["Bob", "Tokyo"],
        ][r]![c]!,
      panel: null,
      onPanelChange: () => {},
    };
    render(<DataView {...props} revealColumn={{ col: 1 }} />);
    const selected = screen
      .getAllByRole("gridcell")
      .filter((c) => c.getAttribute("aria-selected") === "true")
      .map((c) => c.textContent);
    expect(selected).toEqual(["London"]);
  });
});

describe("selection and editor bounds when rows shrink", () => {
  const columns = [
    { name: "name", type: "text" },
    { name: "amount", type: "int" },
  ];
  const rows = [
    ["Alice", "10"],
    ["Bob", "20"],
    ["Carol", "30"],
  ];

  it("clears an out-of-bounds selection when a local filter hides the selected row without calling value out of bounds", () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onEdit = vi.fn();
    render(
      <DataView
        columns={columns}
        rowCount={rows.length}
        value={(r, c) => rows[r]![c]!}
        panel="aggregates"
        onPanelChange={() => {}}
        editable
        onEdit={onEdit}
      />,
    );
    const grid = screen.getByRole("grid");
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[5]!, { button: 0 });
    fireEvent.mouseUp(window);
    grid.focus();
    const source = { ...getContext() };
    expect(isActionEnabled(getAction("db.setCellNull")!, source)).toBe(true);

    // Filter to Alice only: row 2 (Carol) is now out of bounds of the 1-row filtered view.
    fireEvent.click(screen.getByRole("button", { name: "Filter name" }));
    const popup = screen.getByRole("dialog", { name: "Local filter of name" });
    fireEvent.click(within(popup).getByRole("checkbox", { name: "Alice" }));

    expect(screen.getByText("Select a cell")).toBeTruthy();
    expect(isActionEnabled(getAction("db.setCellNull")!, source)).toBe(false);
    fireEvent.keyDown(grid, { key: "c", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(writeText).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();

    // Clearing the filter does not resurrect the dropped row-2 selection.
    fireEvent.click(screen.getByRole("button", { name: "Clear local filter" }));
    expect(screen.getAllByRole("gridcell").filter((c) => c.getAttribute("aria-selected") === "true")).toEqual([]);
  });

  it("clips a multi-row selection to the remaining rows so Aggregates, Copy and Set NULL never touch out-of-bounds rows", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onEdit = vi.fn();
    const groupedRows = [
      ["A", "10"],
      ["A", "20"],
      ["B", "30"],
    ];
    render(
      <DataView
        columns={columns}
        rowCount={groupedRows.length}
        value={(r, c) => groupedRows[r]?.[c] ?? null}
        panel="aggregates"
        onPanelChange={() => {}}
        editable
        onEdit={onEdit}
      />,
    );
    const grid = screen.getByRole("grid");
    const cells = screen.getAllByRole("gridcell");
    // Select all 3 rows in the `amount` column (10, 20, 30).
    fireEvent.mouseDown(cells[1]!, { button: 0 });
    fireEvent.mouseEnter(cells[5]!);
    fireEvent.mouseUp(window);
    grid.focus();

    // Filter down to group A (2 rows) in one step.
    fireEvent.click(screen.getByRole("button", { name: "Filter name" }));
    const popup = screen.getByRole("dialog", { name: "Local filter of name" });
    fireEvent.click(within(popup).getByRole("checkbox", { name: "A" }));

    const table = screen.getByRole("table");
    expect(within(table).getByText("Count").nextElementSibling?.textContent).toBe("2");
    expect(within(table).getByText("Sum").nextElementSibling?.textContent).toBe("30");

    fireEvent.keyDown(grid, { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("10\n20");

    act(() => grid.focus());
    await act(async () => void (await executeAction("db.setCellNull")));
    expect(onEdit.mock.calls).toEqual([
      [0, 1, null],
      [1, 1, null],
    ]);
  });

  it("drops out-of-bounds Ctrl-selected rows in DataView without shifting selection onto unselected rows", () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const fourRows = [
      ["A", "10"],
      ["A", "20"],
      ["A", "30"],
      ["B", "40"],
    ];
    const { rerender } = render(
      <DataView
        columns={columns}
        rowCount={fourRows.length}
        value={(r, c) => fourRows[r]![c]!}
        panel="aggregates"
        onPanelChange={() => {}}
      />,
    );
    const rowNumbers = () =>
      screen
        .getAllByRole("row")
        .slice(1)
        .map((row) => row.firstElementChild as HTMLElement);
    // Select row 0, then Ctrl-click row 1 and row 3 (leaving row 2 unselected; row 3 leads).
    fireEvent.mouseDown(rowNumbers()[0]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(rowNumbers()[1]!, { button: 0, metaKey: true });
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(rowNumbers()[3]!, { button: 0, metaKey: true });
    fireEvent.mouseUp(window);

    // Filter to A (3 rows): lead row 3 disappears, rows 0 and 1 stay selected, row 2 stays unselected.
    fireEvent.click(screen.getByRole("button", { name: "Filter name" }));
    const popup = screen.getByRole("dialog", { name: "Local filter of name" });
    fireEvent.click(within(popup).getByRole("checkbox", { name: "A" }));

    const selectedTexts = () =>
      screen
        .getAllByRole("gridcell")
        .filter((c) => c.getAttribute("aria-selected") === "true")
        .map((c) => c.textContent);
    expect(selectedTexts()).toEqual(["A", "10", "A", "20"]);
    expect(within(screen.getByRole("table")).getByText("Count").nextElementSibling?.textContent).toBe("4");
    fireEvent.keyDown(screen.getByRole("grid"), { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("A\t10\nA\t20");

    // Now select row 2 (extra) then Ctrl-click row 0 (lead in bounds), and shrink rowCount to 2:
    // the out-of-bounds extra row 2 is dropped while lead row 0 remains selected.
    fireEvent.click(screen.getByRole("button", { name: "Clear local filter" }));
    fireEvent.mouseDown(rowNumbers()[2]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(rowNumbers()[0]!, { button: 0, metaKey: true });
    fireEvent.mouseUp(window);
    const twoRows = fourRows.slice(0, 2);
    rerender(
      <DataView
        columns={columns}
        rowCount={twoRows.length}
        value={(r, c) => twoRows[r]![c]!}
        panel="aggregates"
        onPanelChange={() => {}}
      />,
    );
    expect(selectedTexts()).toEqual(["A", "10"]);
    expect(within(screen.getByRole("table")).getByText("Count").nextElementSibling?.textContent).toBe("2");
  });

  it("clears DataView side panel safely when rowCount shrinks to 0 with Value panel and rowState", () => {
    const rowState = vi.fn((r: number) => {
      if (r === undefined || r < 0 || r >= rows.length) throw new Error(`out of bounds rowState(${String(r)})`);
      return null;
    });
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <DataView
          columns={columns}
          rowCount={rows.length}
          value={(r, c) => rows[r]![c]!}
          panel="value"
          onPanelChange={() => {}}
          searchOpen={open}
          onSearchOpenChange={setOpen}
          editable
          onEdit={vi.fn()}
          rowState={rowState}
        />
      );
    }
    render(<Harness />);
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[0]!, { button: 0 });
    fireEvent.mouseUp(window);
    expect(screen.getByRole("textbox", { name: "Value of name" })).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox", { name: "Search in results" }), { target: { value: "no-such-row" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Filter rows" }));
    expect(screen.getByText("Select a cell")).toBeTruthy();
  });

  it("clears selection and ignores navigation/edit/copy keys when rowCount shrinks to 0", () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onSelectionChange = vi.fn();
    const onEdit = vi.fn();
    const { rerender } = render(
      <Grid
        columns={columns}
        rowCount={2}
        value={(r, c) => rows[r]![c]!}
        editable
        onEdit={onEdit}
        onSelectionChange={onSelectionChange}
      />,
    );
    const grid = screen.getByRole("grid");
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[0]!, { button: 0 });
    fireEvent.mouseUp(window);

    rerender(
      <Grid
        columns={columns}
        rowCount={0}
        value={(r, c) => rows[r]![c]!}
        editable
        onEdit={onEdit}
        onSelectionChange={onSelectionChange}
      />,
    );
    expect(onSelectionChange).toHaveBeenLastCalledWith(null);
    fireEvent.keyDown(grid, { key: "c", ctrlKey: true });
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
    expect(onSelectionChange).toHaveBeenLastCalledWith(null);
  });

  it("closes an active editor when its row is removed without editing out of bounds", () => {
    const onEdit = vi.fn();
    const { rerender } = render(
      <Grid columns={columns} rowCount={3} value={(r, c) => rows[r]![c]!} editable onEdit={onEdit} />,
    );
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[4]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Enter", shiftKey: true });
    expect(screen.getByRole("dialog", { name: "Edit name" })).toBeTruthy();

    // Row 2 is removed while the edit dialog is open.
    rerender(<Grid columns={columns} rowCount={1} value={(r, c) => rows[r]![c]!} editable onEdit={onEdit} />);
    expect(screen.queryByRole("dialog", { name: "Edit name" })).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();

    // Growing rowCount back does not reopen the dismissed dialog.
    rerender(<Grid columns={columns} rowCount={3} value={(r, c) => rows[r]![c]!} editable onEdit={onEdit} />);
    expect(screen.queryByRole("dialog", { name: "Edit name" })).toBeNull();
  });

  it("ignores an async full-cell edit load that resolves after its row disappears", async () => {
    let resolveLoad!: (cells: string[]) => void;
    const loadFull = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const onEdit = vi.fn();
    const { rerender } = render(
      <Grid
        columns={columns}
        rowCount={3}
        value={(r, c) => rows[r]![c]!}
        truncated={(r, c) => (r === 2 && c === 0 ? 5000 : null)}
        loadFull={loadFull}
        editable
        onEdit={onEdit}
      />,
    );
    fireEvent.doubleClick(screen.getAllByRole("gridcell")[4]!);
    expect(loadFull).toHaveBeenCalledExactlyOnceWith([{ row: 2, col: 0 }]);

    // Row 2 vanishes before loadFull resolves, even if rowCount grows back before settlement.
    rerender(
      <Grid
        columns={columns}
        rowCount={1}
        value={(r, c) => rows[r]![c]!}
        truncated={(r, c) => (r === 2 && c === 0 ? 5000 : null)}
        loadFull={loadFull}
        editable
        onEdit={onEdit}
      />,
    );
    rerender(
      <Grid
        columns={columns}
        rowCount={3}
        value={(r, c) => rows[r]![c]!}
        truncated={(r, c) => (r === 2 && c === 0 ? 5000 : null)}
        loadFull={loadFull}
        editable
        onEdit={onEdit}
      />,
    );
    await act(async () => {
      resolveLoad(["line1\nline2"]);
      await Promise.resolve();
    });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("boundRange clips blocks, filters extra rows, and promotes surviving Ctrl-selected rows", () => {
    const inBounds = { top: 0, bottom: 1, left: 0, right: 1, lead: { row: 1, col: 0 }, rows: [0] };
    expect(boundRange(inBounds, 2, 2)).toBe(inBounds);
    expect(boundRange(inBounds, 0, 2)).toBeNull();
    expect(boundRange({ top: 0, bottom: 0, left: 0, right: 1, lead: { row: 0, col: 1 }, rows: [2] }, 2, 2)).toEqual({
      top: 0,
      bottom: 0,
      left: 0,
      right: 1,
      lead: { row: 0, col: 1 },
    });
    expect(boundRange({ top: 3, bottom: 3, left: 0, right: 1, lead: { row: 3, col: 1 }, rows: [0, 1] }, 3, 2)).toEqual({
      top: 1,
      bottom: 1,
      left: 0,
      right: 1,
      lead: { row: 1, col: 1 },
      rows: [0],
    });
    expect(boundRange({ top: 2, bottom: 2, left: 0, right: 1, lead: { row: 2, col: 1 }, rows: [0] }, 2, 2)).toEqual({
      top: 0,
      bottom: 0,
      left: 0,
      right: 1,
      lead: { row: 0, col: 1 },
    });
  });
});
