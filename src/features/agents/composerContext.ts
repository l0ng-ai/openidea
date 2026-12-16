import { useLayoutEffect, useSyncExternalStore } from "react";
import type { EditorContext } from "@/bindings";
import { activeEditor, useEditorRegistry } from "@/editor/api";
import { isVirtualUri } from "@/platform/virtualDocs";
import { maybeEditorService } from "@/workbench/contributions";
import { COMPARE_KIND, HOME_KIND, SESSION_KIND } from "./model";

function subscribe(notify: () => void) {
  const tabs = maybeEditorService()?.onOpenTabsChange?.(notify);
  const registry = useEditorRegistry.subscribe(notify);
  return () => {
    tabs?.();
    registry();
  };
}

function editorPath() {
  const service = maybeEditorService();
  const kind = service?.activeInput?.()?.kind;
  const path =
    kind === SESSION_KIND || kind === HOME_KIND || kind === COMPARE_KIND
      ? service?.lastTextEditor?.()?.path
      : (activeEditor()?.ctx.path ?? service?.activePath?.());
  return path && !isVirtualUri(path) ? path : null;
}

export function useComposerEditorPath() {
  return useSyncExternalStore(subscribe, editorPath);
}

// Only a mounted chip can contribute context. Scheduled prompts and background
// actions never infer a file from whichever editor happens to be active.
const shown = new Map<string, { path: string; dirty: boolean }>();

export function useEditorChip(key: string, path: string | null, dirty: boolean) {
  useLayoutEffect(() => {
    if (!path) return;
    shown.set(key, { path, dirty });
    return () => {
      shown.delete(key);
    };
  }, [key, path, dirty]);
}

export function editorContext(key: string): EditorContext | undefined {
  const chip = shown.get(key);
  if (!chip || chip.path !== editorPath()) return;
  const service = maybeEditorService();
  const { path, dirty } = chip;
  return { path, visible: (activeEditor()?.ctx.path ?? service?.activePath?.()) === path, dirty };
}
