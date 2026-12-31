/** The expanded value hint: an object under the mouse as a variables tree (as IDEA). */
import { createRoot } from "react-dom/client";
import type { DebugSessionId, Variable } from "@/platform/ipc";
import { lazyComponent } from "@/ui";
import type { WatchPlace } from "../inlineWatches";
import styles from "./VariablesView.module.css";

const VariablesView = lazyComponent(() => import("./VariablesView").then((m) => m.VariablesView));

export function mountValueTree(
  host: HTMLElement,
  expression: string,
  variable: Variable,
  session: DebugSessionId,
  watchPlace?: WatchPlace,
) {
  const root = createRoot(host);
  root.render(
    <div className={styles.hint}>
      <VariablesView
        roots={[{ key: "hint", kind: "eval", name: expression, variable, error: null }]}
        session={session}
        defaultExpanded={["hint"]}
        watchPlace={watchPlace}
        autoFocus
        aria-label={expression}
      />
    </div>,
  );
  return { unmount: () => queueMicrotask(() => root.unmount()) };
}
