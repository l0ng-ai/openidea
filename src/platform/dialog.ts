import {
  open as pluginOpen,
  save as pluginSave,
  type DialogFilter,
  type OpenDialogOptions,
  type OpenDialogReturn,
  type SaveDialogOptions,
} from "@tauri-apps/plugin-dialog";
import { choosePath, choosePaths, chooseSavePath, commandsRunElsewhere } from "./choosePath";
import { call, commands } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { isWebMode } from "@/platform/webBridge";

export type { SaveDialogOptions, DialogFilter };

// A portal can restart between picks. Choose before showing a dialog so Cancel never triggers a retry.
async function picker(): Promise<"host" | "gtk" | "plugin"> {
  if (isWebMode() || commandsRunElsewhere()) return "host";
  if (usePlatform.getState().os === "linux" && (await commands.fileDialogNeedsGtk().catch(() => false))) return "gtk";
  return "plugin";
}

function gtkPick(options: OpenDialogOptions, save = false) {
  return call(
    commands.gtkPickPaths({
      title: options.title ?? null,
      defaultPath: options.defaultPath ?? null,
      directory: options.directory ?? false,
      multiple: options.multiple ?? false,
      save,
      filters: options.filters ?? [],
    }),
  );
}

export async function open<T extends OpenDialogOptions>(options: T = {} as T): Promise<OpenDialogReturn<T>> {
  const backend = await picker();
  if (backend === "plugin") return pluginOpen(options);
  if (backend === "host") {
    const base = {
      directory: options.directory ?? false,
      title: options.title ?? (options.directory ? "Open Folder" : "Open File"),
      defaultPath: options.defaultPath,
      filters: options.filters,
    };
    if (options.multiple) {
      const paths = await choosePaths(base);
      return (paths.length ? paths : null) as OpenDialogReturn<T>;
    }
    return (await choosePath(base)) as OpenDialogReturn<T>;
  }
  const paths = await gtkPick(options);
  return (options.multiple ? paths : (paths?.[0] ?? null)) as OpenDialogReturn<T>;
}

export async function save(options: SaveDialogOptions = {}): Promise<string | null> {
  const backend = await picker();
  if (backend === "plugin") return pluginSave(options);
  if (backend === "host") return chooseSavePath({ ...options, title: options.title ?? "Save File" });
  return (await gtkPick(options, true))?.[0] ?? null;
}
