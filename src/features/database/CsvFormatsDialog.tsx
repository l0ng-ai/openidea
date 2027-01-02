/** IDEA's Configure CSV Formats: the delimited formats of the user's own, beside the built-in ones they can start from. */
import { useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ListToolbar, moved } from "@/features/settings/pages/ScopesBody";
import { tx } from "@/platform/i18n";
import type { CsvFormat_Serialize as CsvFormat } from "@/platform/ipc";
import { Checkbox, Dialog, EditableCombo, Input, List, Select, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { CodePreview } from "./CodePreview";
import { BUILT_IN_CSV, csvFormatProblem, newCsvFormat, SEPARATORS, shownSeparator, typedSeparator } from "./csvFormats";
import { exportData, ownFormatText, type ExportData, type ExportFormat } from "./export";
import { closeDialog, csvFormats, message, setCsvFormats } from "./store";
import styles from "./Database.module.css";

const VALUE_SEPARATORS = [...SEPARATORS, { value: " ", label: "Space" }].map((s) => ({
  ...s,
  value: shownSeparator(s.value),
}));
const ROW_SEPARATORS = [
  { value: "\\n", label: "Line feed (LF)" },
  { value: "\\r\\n", label: "Carriage return and line feed (CR LF)" },
];

/** Three rows for the preview: one with a NULL, and one with the format's own separator and quote in a value. */
const sample = ({ valueSeparator, quote }: CsvFormat): ExportData => ({
  columns: [
    { name: "id", type: "integer" },
    { name: "email", type: "text" },
    { name: "note", type: "text" },
  ],
  rows: [
    ["1", "customer-1@example.com", null],
    ["2", "customer-2@example.com", `5${quote} pipe${valueSeparator} blue`],
    ["3", "customer-3@example.com", "new"],
  ],
  table: "customers",
  driver: "postgres",
});

export function CsvFormatsDialog() {
  const [own, setOwn] = useState<readonly CsvFormat[]>(() => csvFormats());
  const [selected, setSelected] = useState(0);
  const formats = [...BUILT_IN_CSV, ...own];
  const current = formats[selected]!;
  /** The place among the user's own; negative for a built-in format, which cannot be changed. */
  const index = selected - BUILT_IN_CSV.length;
  const builtIn = index < 0;
  const shownName = builtIn ? tx(current.name) : current.name;
  const problemOf = (format: CsvFormat) =>
    csvFormatProblem(
      format,
      own.filter((f) => f !== format),
    );
  const problem = builtIn ? null : problemOf(current);

  const nameInput = useRef<HTMLInputElement>(null);
  const focusName = useRef(false);
  // A new format is there to be named, and one that stops OK to be corrected.
  useLayoutEffect(() => {
    if (!focusName.current) return;
    focusName.current = false;
    nameInput.current?.focus();
    nameInput.current?.select();
  }, [own.length, selected]);

  const patch = (values: Partial<CsvFormat>) => setOwn(own.map((f, i) => (i === index ? { ...f, ...values } : f)));
  const add = (name: string, from?: CsvFormat) => {
    focusName.current = true;
    setOwn([...own, newCsvFormat(name, own, from)]);
    setSelected(formats.length);
  };
  const save = async () => {
    const broken = own.findIndex(problemOf);
    if (broken >= 0) {
      // Its fields tell what is wrong.
      focusName.current = broken !== index;
      return setSelected(BUILT_IN_CSV.length + broken);
    }
    try {
      await setCsvFormats(own.map((f) => ({ ...f, name: f.name.trim() })));
      closeDialog();
    } catch (e) {
      notifications().notify({ level: "error", title: "Cannot change the setting", body: message(e) });
    }
  };

  const text = (key: "name" | "nullText" | "rowPrefix" | "rowSuffix", label: string) => (
    <>
      <label className={styles.formLabel} htmlFor={`csv-${key}`}>
        {tx(label)}
      </label>
      <Input
        id={`csv-${key}`}
        ref={key === "name" ? nameInput : undefined}
        mono={key !== "name"}
        value={key === "name" ? shownName : current[key]}
        disabled={builtIn}
        onChange={(e) => patch({ [key]: e.target.value })}
      />
    </>
  );
  const separator = (key: "valueSeparator" | "rowSeparator", label: string, options: typeof VALUE_SEPARATORS) => (
    <>
      <label className={styles.formLabel} htmlFor={`csv-${key}`}>
        {tx(label)}
      </label>
      <EditableCombo
        id={`csv-${key}`}
        // Keeps a typed space.
        liveEdit
        value={shownSeparator(current[key])}
        options={options}
        disabled={builtIn}
        onChange={(typed) => patch({ [key]: typedSeparator(typed) })}
        onEnter={() => void save()}
      />
    </>
  );

  return (
    <Dialog
      open
      onClose={closeDialog}
      title="Configure CSV Formats"
      width={760}
      minWidth={560}
      minHeight={360}
      initialSize={{ w: 760, h: 720 }}
      resizable="both"
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "OK", role: "default", disabled: !!problem, title: problem ?? undefined, onClick: () => void save() },
      ]}
    >
      <div className={styles.modifyBody}>
        <div className={styles.modifyMain}>
          <div className={styles.modifyColumns}>
            <ListToolbar
              label="Formats"
              index={index}
              count={own.length}
              onAdd={() => add(tx("New format"))}
              onRemove={() => {
                setOwn(own.filter((_, i) => i !== index));
                setSelected(Math.min(selected, formats.length - 2));
              }}
              onCopy={() => add(tx`${shownName} (copy)`, current)}
              onMove={(d) => {
                setOwn(moved(own, index, d)!);
                setSelected(selected + d);
              }}
            />
            <List
              autoFocus
              aria-label={tx("Formats")}
              className={styles.modifyList}
              items={formats}
              activeIndex={selected}
              onActiveChange={setSelected}
              getKey={(f) => f.id}
              // The list keeps Enter from the dialog.
              onActivate={(_f, _i, e) => e.type === "keydown" && void save()}
              renderItem={(f, { index: row }) => (
                <span className={styles.nodeLabel}>{row < BUILT_IN_CSV.length ? tx(f.name) : f.name}</span>
              )}
            />
          </div>
          <div className={styles.modifyProps}>
            {text("name", "Name:")}
            {separator("valueSeparator", "Value separator:", VALUE_SEPARATORS)}
            {separator("rowSeparator", "Row separator:", ROW_SEPARATORS)}
            {text("nullText", "Null value text:")}
            {text("rowPrefix", "Row prefix:")}
            {text("rowSuffix", "Row suffix:")}
            <span className={styles.formLabel}>
              <T>Quote values:</T>
            </span>
            <Select
              aria-label="Quote values"
              value={current.quoting}
              disabled={builtIn}
              options={[
                { value: "never", label: "Never" },
                { value: "whenNeeded", label: "When needed" },
                { value: "always", label: "Always" },
              ]}
              onChange={(quoting) => patch({ quoting })}
            />
            <span className={styles.formLabel}>
              <T>Quote character:</T>
            </span>
            <Select
              aria-label="Quote character"
              value={current.quote}
              disabled={builtIn}
              options={[
                { value: '"', label: "Double quotes" },
                { value: "'", label: "Single quotes" },
              ]}
              onChange={(quote) => patch({ quote })}
            />
            <span className={styles.formLabel}>
              <T>Quote in a value:</T>
            </span>
            <Select
              aria-label="Quote in a value"
              value={current.quoteEscape}
              disabled={builtIn}
              options={[
                { value: "doubled", label: "Doubled" },
                { value: "backslash", label: "After a backslash" },
              ]}
              onChange={(quoteEscape) => patch({ quoteEscape })}
            />
            <span />
            <Checkbox
              checked={current.columnHeader}
              disabled={builtIn}
              onChange={(columnHeader) => patch({ columnHeader })}
              label="First row is header"
            />
            <span />
            <Checkbox
              checked={current.rowHeader}
              disabled={builtIn}
              onChange={(rowHeader) => patch({ rowHeader })}
              label="First column is header"
            />
            {builtIn && (
              <span className={clsx(styles.formHint, styles.formFull)}>
                <T>A built-in format cannot be changed. Copy it to start one of your own.</T>
              </span>
            )}
            {problem && (
              <span role="alert" className={clsx(styles.sqlFailure, styles.formFull)}>
                {problem}
              </span>
            )}
          </div>
        </div>
        <div className={clsx(styles.modifyPreview, styles.csvPreview)}>
          <div className={styles.previewBlock}>
            <span className={styles.previewTitle}>
              <T>Preview</T>
            </span>
            <CodePreview
              className={styles.exportPreviewText}
              aria-label={tx("Preview")}
              text={
                builtIn
                  ? exportData(current.id as ExportFormat, sample(current), { ...current, transpose: false })
                  : ownFormatText(current, sample(current))
              }
            />
          </div>
        </div>
      </div>
    </Dialog>
  );
}
