import { useEffect, useState } from "react";
import type { DecorationSet, PublishedNotice } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { logError } from "@/platform/errorLog";
import { call, commands } from "@/platform/ipc";
import { isIconName } from "@/ui/icons";
import { registerEditorBanner, type EditorBanner } from "@/workbench/contributions";
import { pluginActionId } from "./corePoints";
import { onMarkerIconsChanged, resolveMarkerIcon } from "./markerIcons";

interface Registration {
  files: Map<string, PublishedNotice>;
  off: () => void;
}
const registrations = new Map<string, Map<string, Registration>>();

function useNotice(plugin: string, notice: PublishedNotice | undefined): EditorBanner | null {
  const [icons, setIcons] = useState<Map<string, string>>();
  useEffect(() => {
    if (!notice) return;
    const { icon, actions } = notice.content;
    const paths = [icon, ...actions.map((a) => a.icon)].filter((p): p is string => !!p && !isIconName(p));
    if (!paths.length) return;
    let generation = 0;
    const load = () => {
      const at = ++generation;
      void Promise.all(paths.map((p) => resolveMarkerIcon(plugin, p))).then((names) => {
        if (at !== generation) return;
        const resolved = new Map<string, string>();
        names.forEach((name, i) => {
          if (name && isIconName(name)) resolved.set(paths[i]!, name);
        });
        setIcons(resolved);
      });
    };
    load();
    const off = onMarkerIconsChanged(load);
    return () => {
      generation++;
      off();
    };
  }, [plugin, notice]);

  if (!notice) return null;
  const icon = (name: string | null) => (name && isIconName(name) ? name : name ? icons?.get(name) : undefined);
  const { content, source, token } = notice;
  return {
    text: content.text,
    source,
    level: content.level === "warning" || content.level === "error" ? content.level : "info",
    icon: icon(content.icon),
    actions: content.actions.map((action, index) => ({
      id: `${token}:${index}`,
      label: action.label,
      tooltip: action.tooltip ?? undefined,
      icon: icon(action.icon),
      run: () => void executeAction(pluginActionId(plugin, action.command), action.argument),
    })),
    dismiss: () =>
      void call(commands.pluginDismissEditorNotice(plugin, token)).catch((error: unknown) =>
        logError("cannot dismiss plugin editor notice", error),
      ),
  };
}

// One native contribution per notice id, regardless of the number of published files.
export function updateEditorNotices(plugin: string, sets: DecorationSet[]) {
  const groups = new Map<string, Map<string, PublishedNotice>>();
  for (const { notice, setId, path } of sets) {
    if (!notice) continue;
    let files = groups.get(setId);
    if (!files) groups.set(setId, (files = new Map()));
    files.set(path, notice);
  }
  const previous = registrations.get(plugin);
  if (!previous && !groups.size) return false;
  const next = new Map<string, Registration>();
  let changed = false;
  for (const [id, files] of groups) {
    const old = previous?.get(id);
    if (
      old &&
      old.files.size === files.size &&
      [...files].every(([path, n]) => old.files.get(path)?.token === n.token)
    ) {
      next.set(id, old);
      continue;
    }
    changed = true;
    const off = registerEditorBanner({
      id: JSON.stringify([plugin, id]),
      order: Infinity,
      useBanner: (path) => useNotice(plugin, files.get(path)),
    });
    next.set(id, { files, off });
  }
  for (const [id, registration] of previous ?? []) {
    if (!next.has(id)) {
      registration.off();
      changed = true;
    }
  }
  if (next.size) registrations.set(plugin, next);
  else registrations.delete(plugin);
  return changed;
}
