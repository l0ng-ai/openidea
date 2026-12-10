import type { MenuOptions } from "@tauri-apps/api/menu";
import { hideContextMenu, resolveMenuItems, showContextMenu, type MenuItem } from "@/ui/Menu";

export async function showTabContextMenu(at: { x: number; y: number }, items: MenuItem[], document: Document) {
  // The child preview window sits above the workbench WebView, including its HTML menus.
  if (document.querySelector("[data-native-preview]")) {
    try {
      const [{ Menu }, { LogicalPosition }] = await Promise.all([
        import("@tauri-apps/api/menu"),
        import("@tauri-apps/api/dpi"),
      ]);
      const menu = await Menu.new({ items: nativeItems(items) });
      try {
        hideContextMenu();
        await menu.popup(new LogicalPosition(at.x, at.y));
      } finally {
        await menu.close().catch(() => {});
      }
      return;
    } catch (error) {
      console.warn("Could not open native editor tab menu", error);
    }
  }

  showContextMenu(at, items);
}

function nativeItems(items: MenuItem[]): NonNullable<MenuOptions["items"]> {
  return resolveMenuItems(items).map((item) => {
    if (item.kind === "separator") return { item: "Separator" };
    const text = item.label.replaceAll("&", "&&");
    if (item.kind !== "item") return { text, enabled: false };
    const enabled = !item.disabled;
    if (item.submenu) return { text, enabled, items: nativeItems(item.submenu) };
    return { text, enabled, checked: item.checked, action: item.run && (() => item.run?.()) };
  });
}
