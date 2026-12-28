import { tx } from "@/platform/i18n";
import type { SqlDialectRule } from "@/platform/ipc";
import { validateSqlFileDialect } from "@/platform/sqlDialectSettings";
import { IconButton, Input, Select, T, type SelectOption } from "@/ui";
import { TableSpeedSearch, useRowSpeedSearch } from "@/ui/TableSpeedSearch";
import { useSettingsForm } from "@/workbench/contributions";
import styles from "./SqlDialectsPage.module.css";

const RULES = "database.sqlDialectRules";
const DIALECTS: SelectOption[] = [
  { value: "generic", label: "Generic SQL" },
  { value: "oracle", label: "Oracle PL/SQL" },
  { value: "postgres", label: "PostgreSQL", verbatim: true },
];
const KINDS: SelectOption[] = [
  { value: "file", label: "File" },
  { value: "directory", label: "Folder" },
  { value: "pattern", label: "File Name Pattern" },
];
const EXAMPLES: Record<SqlDialectRule["kind"], string> = { file: "db/script.sql", directory: "db", pattern: "*.psql" };
const ruleKeys = new WeakMap<SqlDialectRule, number>();
let nextRuleKey = 0;

function ruleKey(rule: SqlDialectRule): number {
  const existing = ruleKeys.get(rule);
  if (existing !== undefined) return existing;
  const key = nextRuleKey++;
  ruleKeys.set(rule, key);
  return key;
}

export function SqlDialectsPage() {
  const form = useSettingsForm();
  const project = form.scope === "project";
  const key = project ? "database.projectSqlDialect" : "database.globalSqlDialect";
  const selected = validateSqlFileDialect(form.useValue(key));
  const rules = (form.useValue(RULES) as SqlDialectRule[] | undefined) ?? [];
  const speed = useRowSpeedSearch(rules.map((rule) => rule.match));
  const setRules = (next: SqlDialectRule[]) => form.set(RULES, next);
  const patch = (index: number, values: Partial<SqlDialectRule>) => {
    const before = rules[index]!;
    const next = { ...before, ...values };
    ruleKeys.set(next, ruleKey(before));
    setRules(rules.map((rule, i) => (i === index ? next : rule)));
  };
  const move = (index: number, delta: number) => {
    const next = [...rules];
    [next[index], next[index + delta]] = [next[index + delta]!, next[index]!];
    setRules(next);
  };
  const defaultLabel = project ? tx("Project SQL Dialect") : tx("Global SQL Dialect");
  const chooseDialect: SelectOption = { value: "", label: "Select Dialect" };

  return (
    <div className={styles.page}>
      <label className={styles.defaultRow}>
        <span>{defaultLabel}</span>
        <Select
          searchable
          aria-label={defaultLabel}
          value={selected ?? ""}
          options={[{ value: "", label: project ? "Inherit Global Dialect" : "Automatic" }, ...DIALECTS]}
          onChange={(value) => form.set(key, validateSqlFileDialect(value))}
        />
      </label>
      {project && (
        <>
          <div className={styles.list} role="table" aria-label={tx("SQL Dialect Rules")}>
            <div className={styles.head} role="row" onClick={speed.focusRow}>
              <span role="columnheader">
                <T>Type</T>
              </span>
              <span role="columnheader">
                <T>Path or Pattern</T>
              </span>
              <span role="columnheader">
                <T>SQL Dialect</T>
              </span>
              <span />
            </div>
            {rules.map((rule, index) => (
              <div className={styles.row} role="row" key={ruleKey(rule)} {...speed.rowProps(index)}>
                <div role="cell">
                  <Select
                    aria-label={tx("Type")}
                    value={rule.kind}
                    options={KINDS}
                    onChange={(kind) => patch(index, { kind: kind as SqlDialectRule["kind"] })}
                  />
                </div>
                <div role="cell">
                  <Input
                    mono
                    aria-label={tx("Path or Pattern")}
                    data-search-label
                    placeholder={EXAMPLES[rule.kind]}
                    value={rule.match}
                    invalid={!rule.match.trim()}
                    onChange={(event) => patch(index, { match: event.target.value })}
                  />
                </div>
                <div role="cell">
                  <Select
                    searchable
                    aria-label={tx("SQL Dialect")}
                    value={rule.dialect ?? ""}
                    options={[chooseDialect, ...DIALECTS]}
                    onChange={(value) => patch(index, { dialect: validateSqlFileDialect(value) })}
                  />
                </div>
                <div role="cell" className={styles.actions}>
                  <IconButton
                    icon="chevron-up"
                    title="Move Up"
                    size="small"
                    disabled={!index}
                    onClick={() => move(index, -1)}
                  />
                  <IconButton
                    icon="chevron-down"
                    title="Move Down"
                    size="small"
                    disabled={index === rules.length - 1}
                    onClick={() => move(index, 1)}
                  />
                  <IconButton
                    icon="trash"
                    title="Remove"
                    size="small"
                    onClick={() => setRules(rules.filter((_, i) => i !== index))}
                  />
                </div>
              </div>
            ))}
          </div>
          <div>
            <IconButton
              icon="plus"
              size="small"
              title="Add Dialect Rule"
              onClick={() => setRules([...rules, { kind: "file", match: "", dialect: null }])}
            />
            <TableSpeedSearch search={speed} />
          </div>
          <p className={styles.hint}>
            <T>
              Paths are relative to the project root. An exact file comes first, then the first matching file name
              pattern, then the nearest matching folder.
            </T>
          </p>
        </>
      )}
    </div>
  );
}
