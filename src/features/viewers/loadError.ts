import { isErrorKind } from "@/platform/ipc";
import { maybeEditorService } from "@/workbench/contributions";

/** The message to show when a viewer can't read its file; a tab whose file is gone closes instead, as text tabs do. */
export function loadError(tabKey: string, e: unknown): string {
  if (isErrorKind(e, "notFound")) void maybeEditorService()?.closeInput?.(tabKey);
  return e instanceof Error ? e.message : String(e);
}
