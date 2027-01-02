/**
 * Quick Lists (Settings › Appearance & Behavior › Quick Lists): user-defined
 * popup menus of chosen IDE actions. Each quick list registers as a bindable
 * action (`quickList.<id>`) in Settings › Keymap and Search Everywhere.
 */
import {
  actionToggled,
  executeActionFrom,
  getAction,
  isActionEnabled,
  isActionVisible,
  type Action,
} from "@/platform/actions";
import { getContext, type ContextKeys } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { showContextMenu, type MenuItem } from "@/ui";

export const QUICK_LIST_ACTION_PREFIX = "quickList.";
export const QUICK_LIST_SEPARATOR = "-";
export const QUICK_LIST_CATEGORY = "Quick Lists";

export interface QuickListValid {
  id: string;
  name: string;
  description: string;
  /** Action ids in display order, or `"-"` for a separator. */
  actions: string[];
}

export const quickListActionId = (id: string) => `${QUICK_LIST_ACTION_PREFIX}${id}`;
export const isQuickListActionId = (id: string) => id.startsWith(QUICK_LIST_ACTION_PREFIX);

/** Slugified stable id for a hand-edited entry that omitted `id`. */
function fallbackId(name: string, index: number): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `list-${index + 1}`;
}

/** Unique id for a newly created quick list (renaming keeps the id so Keymap bindings survive). */
export function newQuickListId(existing: readonly QuickListValid[]): string {
  const used = new Set(existing.map((l) => l.id));
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID().slice(0, 8) : null;
  if (random && !used.has(random)) return random;
  for (let n = 1; ; n++) {
    const candidate = `list-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

export function quickListDisplayName(list: Pick<QuickListValid, "name">): string {
  return list.name.trim() || tx("Untitled Quick List");
}

/** Validates persisted `quickLists` from TOML / settings without throwing. */
export function validateQuickLists(raw: unknown): QuickListValid[] {
  if (!Array.isArray(raw)) return [];
  const usedIds = new Set<string>();
  const out: QuickListValid[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name : "";
    const description = typeof o.description === "string" ? o.description : "";
    const rawId = typeof o.id === "string" ? o.id.trim() : "";
    let id = rawId || fallbackId(name, i);
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix++;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);
    const actions = Array.isArray(o.actions)
      ? o.actions.filter((a): a is string => typeof a === "string" && !!a.trim()).map((a) => a.trim())
      : [];
    out.push({ id, name, description, actions });
  }
  return out;
}

/**
 * Builds the popup menu items for a Quick List, evaluating visibility and
 * enablement against `ctx` captured before the popup took focus.
 */
export function buildQuickListMenuItems(list: QuickListValid, ctx: ContextKeys = getContext()): MenuItem[] {
  const selfId = quickListActionId(list.id);
  const items: MenuItem[] = [];
  let hasActionItem = false;

  for (let i = 0; i < list.actions.length; i++) {
    const entry = list.actions[i]!;
    if (entry === QUICK_LIST_SEPARATOR) {
      if (items.length && items[items.length - 1]!.kind !== "separator") {
        items.push({ kind: "separator" });
      }
      continue;
    }
    if (entry === selfId) continue;
    const action = getAction(entry);
    if (!action || !isActionVisible(action, ctx)) continue;
    hasActionItem = true;
    items.push({
      id: `${action.id}#${i}`,
      label: action.title,
      verbatim: true,
      icon: action.icon,
      shortcut: shortcutLabel(action.id),
      disabled: !isActionEnabled(action, ctx),
      checked: actionToggled(action),
      // Defer past Popup's unmount focus restoration so editor/view-scoped actions
      // see restored focus and nested popups/dialogs aren't stolen from.
      run: () => {
        setTimeout(() => void executeActionFrom("menu", action.id), 0);
      },
    });
  }

  while (items.length && items[items.length - 1]!.kind === "separator") items.pop();

  if (!hasActionItem) {
    const hasConfigured = list.actions.some((a) => a !== QUICK_LIST_SEPARATOR && a !== selfId);
    items.push({
      id: "quicklist.empty",
      label: hasConfigured ? "No actions available" : "No actions in this quick list",
      disabled: true,
    });
  }

  return items;
}

/** Opens a Quick List as a centered, numbered IDEA-style popup menu. */
export function showQuickList(list: QuickListValid): void {
  const snapshot = getContext();
  const title = quickListDisplayName(list);
  showContextMenu("center", buildQuickListMenuItems(list, snapshot), {
    title,
    verbatimTitle: true,
    numbers: true,
  });
}

/** Converts a Quick List into a registered IDE action (bindable in Keymap and searchable). */
export function quickListToAction(list: QuickListValid): Action {
  const trimmed = list.name.trim();
  const verbatim = trimmed.length > 0;
  const title = verbatim ? trimmed : "Untitled Quick List";
  const description = list.description.trim() || undefined;
  const keywords = ["quick list", ...(verbatim ? [trimmed] : []), ...(description ? [description] : [])];
  return {
    id: quickListActionId(list.id),
    title,
    verbatim,
    category: QUICK_LIST_CATEGORY,
    description,
    icon: "list",
    keyWhen: "!popupOpen",
    keywords,
    run: () => showQuickList(list),
  };
}

/**
 * Overlays staged/configured Quick Lists onto an action map, always stripping
 * stale `quickList.*` entries from earlier states.
 */
export function overlayQuickListActions(
  actionMap: ReadonlyMap<string, Action>,
  rawQuickLists: unknown,
): ReadonlyMap<string, Action> {
  const lists = validateQuickLists(rawQuickLists);
  const hasQuickList = [...actionMap.keys()].some(isQuickListActionId);
  if (!lists.length && !hasQuickList) return actionMap;
  const next = new Map<string, Action>();
  for (const [id, action] of actionMap) {
    if (!isQuickListActionId(id)) next.set(id, action);
  }
  for (const list of lists) {
    const action = quickListToAction(list);
    next.set(action.id, {
      ...action,
      title: action.verbatim ? action.title : tx(action.title),
      category: action.category ? tx(action.category) : undefined,
    });
  }
  return next;
}
