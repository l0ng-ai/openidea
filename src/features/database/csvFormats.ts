/** The model of the Configure CSV Formats dialog: the formats it lists and what one needs to be saved. */
import { tx } from "@/platform/i18n";
import type { CsvFormat_Serialize as CsvFormat } from "@/platform/ipc";
import { extractorGroups } from "./DataView";
import { exportFormats, fileFormats } from "./export";
import { SEPARATED_STYLE } from "./model";

/** The separators to pick from for the values of a row. */
export const SEPARATORS = [
  { value: ",", label: "Comma" },
  { value: "\t", label: "Tab" },
  { value: ";", label: "Semicolon" },
  { value: "|", label: "Pipe" },
];

const BLANK = { ...SEPARATED_STYLE, valueSeparator: ",", columnHeader: false, rowHeader: false };

/**
 * The built-in delimited formats as the extractor list copies them, to look at and to start a copy from. TSV
 * writes a space for a tab or a line break in a value instead of quoting it.
 */
export const BUILT_IN_CSV: readonly CsvFormat[] = exportFormats({}).flatMap(({ id, label, separator }) =>
  separator
    ? [
        {
          ...BLANK,
          id,
          name: label,
          valueSeparator: separator,
          rowSeparator: id === "csv" ? "\r\n" : BLANK.rowSeparator,
          quoting: id === "tsv" ? "never" : BLANK.quoting,
        },
      ]
    : [],
);

/** The names in the extractor list and in Export Data, in lower case: those of the built-in formats and of `own`. */
function takenNames(own: readonly CsvFormat[]): Set<string> {
  const listed = [...extractorGroups({}).flatMap(({ items }) => items), ...fileFormats({})];
  const builtIn = listed.map(({ label }) => tx(label));
  return new Set([...builtIn, ...own.map(({ name }) => name.trim())].map((name) => name.toLowerCase()));
}

/** A further format beside `own`, a copy of `from` if given, under `name` or the next free name after it. */
export function newCsvFormat(name: string, own: readonly CsvFormat[], from: Partial<CsvFormat> = {}): CsvFormat {
  const taken = takenNames(own);
  let free = name;
  for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${name} ${n}`;
  return { ...BLANK, ...from, id: crypto.randomUUID(), name: free };
}

const ESCAPES: Readonly<Record<string, string>> = { "\t": "\\t", "\n": "\\n", "\r": "\\r" };

/** A separator as its field shows it, and the separator that a typed text means. */
export const shownSeparator = (separator: string) => separator.replace(/[\t\n\r]/g, (c) => ESCAPES[c]!);
export const typedSeparator = (text: string) =>
  Object.entries(ESCAPES).reduce((separator, [c, escape]) => separator.replaceAll(escape, c), text);

/** Why the format cannot be saved beside `others`, or null when it can. */
export function csvFormatProblem(format: CsvFormat, others: readonly CsvFormat[]): string | null {
  const name = format.name.trim();
  if (!name) return tx("Enter a name.");
  if (takenNames(others).has(name.toLowerCase())) return tx("Another format already has this name.");
  if (!format.valueSeparator) return tx("Enter a value separator.");
  if (!format.rowSeparator) return tx("Enter a row separator.");
  if (format.valueSeparator === format.rowSeparator)
    return tx("The value separator and the row separator must be different.");
  if (format.valueSeparator === format.quote)
    return tx("The value separator and the quote character must be different.");
  return null;
}
