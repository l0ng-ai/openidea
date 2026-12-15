/** The variables table and the functions hint of the live and postfix template editors. */
import clsx from "clsx";
import { Checkbox, Input, T } from "@/ui";
import { tx } from "@/platform/i18n";
import type { TemplateVariable } from "../live/model";
import styles from "./Settings.module.css";

export function TemplateVariablesTable({
  variables,
  onChange,
}: {
  variables: readonly TemplateVariable[];
  onChange: (name: string, patch: Partial<TemplateVariable>) => void;
}) {
  if (!variables.length) return null;
  return (
    <table className={clsx(styles.table, styles.liveVariables)}>
      <thead>
        <tr>
          <th>
            <T>Variable</T>
          </th>
          <th>
            <T>Expression</T>
          </th>
          <th>
            <T>Default value</T>
          </th>
          <th>
            <T>Skip if defined</T>
          </th>
        </tr>
      </thead>
      <tbody>
        {variables.map((v) => (
          <tr key={v.name}>
            <td>{v.name}</td>
            <td>
              <Input
                mono
                value={v.expression ?? ""}
                placeholder="className()"
                onChange={(e) => onChange(v.name, { expression: e.target.value || undefined })}
                aria-label={tx`${v.name} expression`}
              />
            </td>
            <td>
              <Input
                mono
                value={v.defaultValue ?? ""}
                placeholder='"value"'
                onChange={(e) => onChange(v.name, { defaultValue: e.target.value || undefined })}
                aria-label={tx`${v.name} default value`}
              />
            </td>
            <td>
              <Checkbox
                checked={!!v.skipIfDefined}
                onChange={(c) => onChange(v.name, { skipIfDefined: c })}
                aria-label={tx`Skip ${v.name} if defined`}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function TemplateFunctionsHint() {
  return (
    <div className={styles.hint}>
      <T>Functions:</T> <code>className()</code> <code>methodName()</code> <code>fileName()</code>{" "}
      <code>fileNameWithoutExtension()</code> <code>date(&quot;yyyy-MM-dd&quot;)</code> <code>time()</code>{" "}
      <code>user()</code> <code>clipboard()</code> <code>complete()</code> <code>suggestVariableName()</code>{" "}
      <code>commentStart()</code> <code>capitalize(…)</code> <code>camelCase(…)</code> <code>snakeCase(…)</code>
    </div>
  );
}
