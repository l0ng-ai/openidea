/** The first rows of an Excel export as the sheet will show them, with its column letters and row numbers. */
import clsx from "clsx";
import { columnName, type Sheet } from "./xlsx";
import styles from "./Database.module.css";

export function SheetPreview({
  sheet,
  className,
  "aria-label": ariaLabel,
}: {
  sheet: Sheet;
  className?: string;
  "aria-label": string;
}) {
  const columns = Array.from({ length: sheet.columns }, (_, col) => columnName(col));
  return (
    <div className={clsx(styles.sheetPreview, className)}>
      <table aria-label={ariaLabel}>
        <thead>
          <tr>
            <td />
            {columns.map((name) => (
              <th key={name} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: sheet.rows }, (_, row) => (
            <tr key={row}>
              <th scope="row">{row + 1}</th>
              {columns.map((name, col) => {
                const value = sheet.value(row, col);
                return (
                  <td key={name} data-kind={value.kind}>
                    {value.kind === "empty" ? null : value.text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
