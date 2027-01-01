import type { EngineChanges } from "@/bindings";
import { tx } from "@/platform/i18n";
import { confirm } from "@/workbench/messages";

const OK_LABELS = { build: "Build", rebuild: "Rebuild", artifacts: "Build", clean: "Delete" } as const;

/**
 * A project of an engine built from source shares its build with that engine: asks before a build
 * or clean changes the engine's own files.
 */
export function confirmEngineChanges(changes: EngineChanges, kind: keyof typeof OK_LABELS): Promise<boolean> {
  const { count, deletes, editor, files } = changes;
  const text = [
    deletes
      ? tx`This project shares its build with the engine. Files and folders of the engine that will be deleted: ${count}.`
      : tx`This project shares its build with the engine. Files of the engine that will be rebuilt: ${count}.`,
    ...(deletes && editor ? [tx("The Unreal Editor is one of them and won't start until it is built again.")] : []),
    tx("Building the engine again can take a long time."),
  ].join(" ");
  const list = [...files, ...(count > files.length ? [tx("The Build window lists all of them.")] : [])].join("\n");
  return confirm({
    title: deletes ? "Delete Engine Files?" : "Rebuild Engine Files?",
    message: `${text}\n\n${list}`,
    ok: deletes && kind === "rebuild" ? "Delete and Rebuild" : OK_LABELS[kind],
    icon: "warning",
    focusCancel: true,
  });
}
