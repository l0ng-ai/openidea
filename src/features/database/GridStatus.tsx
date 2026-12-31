/** Status bar items of the data grid with the focus (IDEA's Aggregator and Grid Position widgets). */
import { useEffect, useRef, useState } from "react";
import { BarButton, Menu, type MenuItem } from "@/ui";
import { tx, txNumber, useTx } from "@/platform/i18n";
import {
  copyAggregate,
  setStatusAggregate,
  useStatusAggregate,
  useStatusGrid,
  type CellActions,
  type GridSelection,
} from "./cellActions";
import { AGGREGATE_ROWS, aggregateText, shownAggregate, type Aggregates } from "./resultView";
import styles from "./Database.module.css";

/** How long a selection must rest before its aggregate is worked out: a drag changes it with every cell. */
const AGGREGATE_DELAY_MS = 50;
/** The longest value shown, as in IDEA. */
const MAX_VALUE_LENGTH = 50;

/** `63 cells, 63 rows  1:7`: the selection's size, then its first row and column; one cell has only the position. */
export function selectionText({ cells, rows, row, column }: GridSelection): string {
  const position = `${row}:${column}`;
  if (cells === 1) return position;
  const size = rows === 1 ? tx`${txNumber(cells)} cells, 1 row` : tx`${txNumber(cells)} cells, ${txNumber(rows)} rows`;
  return `${size}  ${position}`;
}

/** The aggregate shown for the grid's selection, its value on one line and cut when long; null without a selection. */
function shownResult(grid: CellActions, chosen: keyof Aggregates): { label: string; value: string } | null {
  const a = grid.aggregates();
  if (!a) return null;
  const key = shownAggregate(a, chosen);
  const label = AGGREGATE_ROWS.find((row) => row[1] === key)![0];
  const value = (aggregateText(a, key) ?? "").replace(/\r\n|\r|\n/g, "↵");
  return { label, value: value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH)}…` : value };
}

export function GridPositionStatus() {
  useTx();
  const { grid } = useStatusGrid();
  const selection = grid?.selection();
  return selection ? <span className={styles.gridPosition}>{selectionText(selection)}</span> : null;
}

export function GridAggregateStatus() {
  useTx();
  const { grid, change } = useStatusGrid();
  const { key } = useStatusAggregate();
  const [result, setResult] = useState<ReturnType<typeof shownResult>>(null);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => setResult(grid && shownResult(grid, key)), AGGREGATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [grid, change, key]);
  // Its menu closes with the selection, and does not open by itself for the next one.
  if (open && !(grid && result)) setOpen(false);
  if (!grid || !result) return null;
  const items: MenuItem[] = [
    { label: "Copy Aggregation Result", icon: "copy", run: () => copyAggregate(grid) },
    { kind: "separator" },
    ...AGGREGATE_ROWS.map(([label, k]) => ({
      label,
      checked: k === key,
      run: () => setStatusAggregate(k),
    })),
  ];
  if (grid.showAggregates)
    items.push({ kind: "separator" }, { label: "Show Aggregate View", run: () => grid.showAggregates?.() });
  return (
    <>
      <BarButton
        ref={ref}
        tooltip="Aggregator"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {`${tx(result.label)}: ${result.value}`}
      </BarButton>
      <Menu open={open} onClose={() => setOpen(false)} anchor={ref} placement="top-end" items={items} />
    </>
  );
}
