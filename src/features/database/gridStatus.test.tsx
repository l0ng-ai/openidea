import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installCellActions, setStatusAggregate } from "./cellActions";
import { registerStatusItem } from "@/workbench/contributions";
import { StatusBar } from "@/workbench/StatusBar";
import { Grid } from "./Grid";
import { GridAggregateStatus, GridPositionStatus, selectionText } from "./GridStatus";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 24,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 24, key: index })),
    scrollToIndex: () => {},
    measure: () => {},
  }),
}));

const ROWS = [
  ["10", "Oslo"],
  ["2.5", "Lima"],
  ["4", "Rome"],
];

let dispose: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  dispose = installCellActions();
});
afterEach(() => {
  dispose();
  setStatusAggregate("sum");
  vi.useRealTimers();
});

const footer = (
  <footer data-status-bar="">
    <span data-testid="aggregate">
      <GridAggregateStatus />
    </span>
    <span data-testid="position">
      <GridPositionStatus />
    </span>
  </footer>
);

const page = (grid: ReactNode) => (
  <>
    {grid}
    <input aria-label="elsewhere" />
    {footer}
  </>
);

const renderGrid = (onShowAggregates?: () => void) =>
  render(
    page(
      <Grid
        columns={[
          { name: "amount", type: "numeric" },
          { name: "city", type: "text" },
        ]}
        rowCount={3}
        firstRowNumber={11}
        value={(r, c) => ROWS[r]![c]!}
        onShowAggregates={onShowAggregates}
      />,
    ),
  );

/** A grid of one numeric cell. */
const oneCell = () => <Grid columns={[{ name: "amount", type: "numeric" }]} rowCount={1} value={() => "7"} />;

/** Drags from one cell to another; the grid lists its cells row by row, two in each. */
function select(from: number, to: number) {
  const cells = screen.getAllByRole("gridcell");
  fireEvent.mouseDown(cells[from]!, { button: 0 });
  fireEvent.mouseEnter(cells[to]!);
  fireEvent.mouseUp(window);
  act(() => vi.advanceTimersByTime(50));
}
const shown = () => [screen.getByTestId("aggregate").textContent, screen.getByTestId("position").textContent];

it("describes a selection by its size and its first cell", () => {
  expect(selectionText({ cells: 63, rows: 63, row: 1, column: 7 })).toBe("63 cells, 63 rows  1:7");
  expect(selectionText({ cells: 4, rows: 1, row: 2, column: 1 })).toBe("4 cells, 1 row  2:1");
  expect(selectionText({ cells: 1, rows: 1, row: 5, column: 3 })).toBe("5:3");
});

it("shows the size, the position and the Sum of the focused grid's selection", () => {
  renderGrid();
  expect(shown()).toEqual(["", ""]);
  select(0, 4); // the amounts
  expect(shown()).toEqual(["Sum: 16.5", "3 cells, 3 rows  11:1"]);
  select(3, 3); // one city: text has no Sum
  expect(shown()).toEqual(["Count: 1", "12:2"]);

  act(() => screen.getByLabelText("elsewhere").focus());
  expect(shown()).toEqual(["", ""]);
});

it("remembers the chosen aggregate and opens the Aggregates panel", () => {
  const onShowAggregates = vi.fn();
  renderGrid(onShowAggregates);
  select(0, 4);
  const open = () => fireEvent.click(screen.getByRole("button", { name: /^(Sum|Max):/ }));
  open();
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Max" }));
  act(() => vi.advanceTimersByTime(50));
  expect(shown()).toEqual(["Max: 10", "3 cells, 3 rows  11:1"]);
  expect(localStorage.getItem("openidea.database.statusAggregate.v1")).toBe("max");
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "Show Aggregate View" }));
  expect(onShowAggregates).toHaveBeenCalledTimes(1);
});

it("closes the menu with its grid, so that the next selection does not open it", () => {
  const { rerender } = renderGrid();
  select(0, 4);
  fireEvent.click(screen.getByRole("button", { name: /^Sum:/ }));
  expect(screen.getAllByRole("menu")).toHaveLength(1);

  rerender(page(null));
  expect(shown()).toEqual(["", ""]);
  rerender(page(oneCell()));
  select(0, 0);
  expect(shown()).toEqual(["Sum: 7", "1:1"]);
  expect(screen.queryAllByRole("menu")).toHaveLength(0);
});

it("keeps the selection shown while the status bar has the focus", () => {
  const off = registerStatusItem({ id: "test.position", align: "right", priority: 1, component: GridPositionStatus });
  try {
    render(
      <>
        {oneCell()}
        <StatusBar />
      </>,
    );
    select(0, 0);
    const bar = screen.getByRole("contentinfo", { name: "Status bar" });
    bar.tabIndex = -1;
    act(() => bar.focus());
    expect(bar.textContent).toBe("1:1");
  } finally {
    off();
  }
});

it("describes a tab's grid again when the user returns to the tab", () => {
  render(
    page(
      <div data-testid="host" data-editor-focus="" tabIndex={-1}>
        {oneCell()}
      </div>,
    ),
  );
  select(0, 0);
  act(() => screen.getByLabelText("elsewhere").focus());
  expect(shown()).toEqual(["", ""]);
  act(() => screen.getByTestId("host").focus());
  act(() => vi.advanceTimersByTime(50));
  expect(shown()).toEqual(["Sum: 7", "1:1"]);
});
