import type { EngineChanges } from "@/bindings";
import { tx } from "@/platform/i18n";
import { confirm } from "@/workbench/messages";

const OK_LABELS = { build: "Build", rebuild: "Rebuild", artifacts: "Build", clean: "Delete" } as const;

/**
 * A project of an engine built from source shares its build with that engine: asks before a build
 * or clean changes the engine's own files.
 */
export function confirmEngineChanges(changes: EngineChanges, kind: keyof typeof OK_LABELS): Promise<boolean> {
  const { count, deletes, editor } = changes;
  const rebuilds = deletes && kind === "rebuild";
  const message = [
    rebuilds
      ? tx`This also rebuilds the Unreal Engine, because the project shares its build with the engine. ${count} files and folders of the engine will be deleted first.`
      : deletes
        ? tx`This also deletes the build of the Unreal Engine, because the project shares its build with the engine. ${count} files and folders will be deleted.`
        : tx`This also rebuilds ${count} files of the Unreal Engine, because the project shares its build with the engine.`,
    ...(deletes && editor ? [tx("The Unreal Editor won't start until the engine is built again.")] : []),
    tx("Building the engine again can take a long time."),
  ].join(" ");
  return confirm({
    title: rebuilds ? "Rebuild the Engine Too?" : deletes ? "Delete Engine Files?" : "Rebuild Engine Files?",
    message,
    ok: rebuilds ? "Delete and Rebuild" : OK_LABELS[kind],
    icon: "warning",
    focusCancel: true,
  });
}
