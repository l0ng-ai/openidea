/** The selected item of the plugin view with the keyboard focus, for commands run without an argument. */
import type { MenuItem } from "@/ui";

/** Each rendered view root → its item menu, read when a command runs from a shortcut. */
const viewMenus = new WeakMap<Element, (key: string) => MenuItem[]>();

export function viewItemProps(
  pluginId: string,
  itemMenu: ((key: string) => MenuItem[]) | undefined,
  selected?: string,
) {
  return {
    ref: (el: HTMLDivElement | null) => {
      if (el && itemMenu) viewMenus.set(el, itemMenu);
    },
    "data-plugin-view": pluginId,
    "data-selected-key": selected,
  };
}

const offers = (items: MenuItem[], action: string): boolean =>
  items.some((i) =>
    i.kind === "action"
      ? i.action === action
      : (i.kind ?? "item") === "item" && offers(("submenu" in i && i.submenu) || [], action),
  );

/**
 * The argument a plugin command run without one (a shortcut, Find Action) gets from the plugin's
 * view that has the keyboard focus: the selected item's key, when that item's context menu offers
 * the command — the same argument as from the menu. Null when the focus is elsewhere, in another
 * plugin's view, nothing is selected, or the menu doesn't offer the command there.
 */
export function focusedViewItem(
  pluginId: string,
  action: string,
  focused: Element | null = document.activeElement,
): string | null {
  const view = focused?.closest<HTMLElement>("[data-plugin-view]");
  const key = view?.dataset.selectedKey;
  if (!view || view.dataset.pluginView !== pluginId || key === undefined) return null;
  const menu = viewMenus.get(view);
  return menu && offers(menu(key), action) ? key : null;
}
