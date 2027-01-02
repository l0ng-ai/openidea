/** The selected variable in the Debug console prompt: an inline value tree below the input, as in PyCharm. */
import { useState } from "react";
import { lazyComponent } from "@/ui";
import type { DebugSessionId, Variable } from "@/platform/ipc";
import styles from "./DebugToolWindow.module.css";

const VariablesView = lazyComponent(() => import("./VariablesView").then((m) => m.VariablesView));

export function ConsoleValueView({
  session,
  expression,
  variable,
  count,
  maxHeight,
}: {
  session: DebugSessionId;
  expression: string;
  variable: Variable;
  /** Size debugpy reports for the value; shown as `{dict: 12}` on the root row. */
  count: number | null;
  /** Height left in the console under the prompt; the tree scrolls inside it. */
  maxHeight: number;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      className={styles.consoleValueView}
      data-console-value=""
      data-expanded={expanded ? "" : undefined}
      style={{ maxHeight }}
    >
      <VariablesView
        roots={[{ key: "console-value", kind: "eval", name: expression, variable, error: null }]}
        session={session}
        consoleValue
        rootCount={count}
        onExpandedChange={(next) => setExpanded(next.has("console-value"))}
        aria-label={expression}
      />
    </div>
  );
}
