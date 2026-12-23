import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import type { MenuItem } from "@/ui";
import {
  serviceSelectionContributions,
  type ServiceContext,
  type ServiceItemAction,
  type ServiceProviderContribution,
} from "@/workbench/contributions";
import type { Located } from "./tree";

/** A selected group already targets its descendants; don't invoke those twice. */
export function selectedServices(keys: Set<string>, index: Map<string, Located>): Located[] {
  const descendants = new Set<string>();
  const visit = (key: string) => {
    for (const child of index.get(key)?.item.children ?? []) {
      descendants.add(child.key);
      visit(child.key);
    }
  };
  keys.forEach(visit);
  return [...keys].flatMap((key) => {
    const node = index.get(key);
    return node && !descendants.has(key) ? [node] : [];
  });
}

function batch<T extends { disabled?: boolean; run?: () => void }>(items: T[]): T {
  const enabled = items.filter((item) => !item.disabled);
  return { ...items[0]!, disabled: !enabled.length, run: () => enabled.forEach((item) => item.run?.()) };
}

/** The selected services as other features see them; null when a selected node is no service (a group). */
export function selectionContexts(
  selection: Located[],
  providers: readonly ServiceProviderContribution[],
): ServiceContext[] | null {
  const contexts = selection.map(({ item, provider }) => providers.find((p) => p.id === provider)?.context?.(item));
  return contexts.length && contexts.every((c) => !!c) ? (contexts as ServiceContext[]) : null;
}

function contributed<T>(
  selection: Located[],
  providers: readonly ServiceProviderContribution[],
  pick: (c: ReturnType<typeof serviceSelectionContributions>[number], services: ServiceContext[]) => T[] | undefined,
): T[] {
  const services = selectionContexts(selection, providers);
  if (!services) return [];
  return serviceSelectionContributions().flatMap((c) => {
    try {
      return pick(c, services) ?? [];
    } catch (e) {
      console.error(`services contribution ${c.id} failed`, e);
      return [];
    }
  });
}

export function selectionActions(
  selection: Located[],
  providers: readonly ServiceProviderContribution[],
): ServiceItemAction[] {
  const groups = selection.map(({ item, provider }) => providers.find((p) => p.id === provider)?.actions?.(item) ?? []);
  const merged = (groups[0] ?? []).flatMap((action) => {
    const matches = groups.flatMap((group) => group.filter((a) => a.id === action.id));
    return matches.length === groups.length ? [batch(matches)] : [];
  });
  const batched = soleProvider(selection, providers)?.batchActions?.(selection.map((s) => s.item)) ?? [];
  const own = merged.map((action) => batched.find((a) => a.id === action.id) ?? action);
  return [...own, ...contributed(selection, providers, (c, services) => c.actions?.(services))];
}

/** The provider of every node of a selection of several, when they share one. */
function soleProvider(
  selection: Located[],
  providers: readonly ServiceProviderContribution[],
): ServiceProviderContribution | undefined {
  if (selection.length < 2) return undefined;
  const id = selection[0]!.provider;
  return selection.every((s) => s.provider === id) ? providers.find((p) => p.id === id) : undefined;
}

function menuKey(item: MenuItem): string | undefined {
  if (item.kind === "separator" || item.kind === "header") return undefined;
  return item.kind === "action" ? item.action : (item.id ?? item.label);
}

function commonMenu(groups: MenuItem[][]): MenuItem[] {
  return (groups[0] ?? []).flatMap((item): MenuItem[] => {
    const key = menuKey(item);
    if (!key) return [item];
    const matches = groups.flatMap((group) => group.filter((entry) => menuKey(entry) === key));
    if (matches.length !== groups.length) return [];
    const entries = matches
      .map((entry) => {
        if (entry.kind !== "action") return entry;
        const action = getAction(entry.action);
        return {
          label: entry.label ?? action?.title ?? entry.action,
          icon: entry.icon ?? action?.icon,
          disabled: entry.disabled || !action || !isActionEnabled(action),
          run: () => void executeAction(entry.action, entry.arg),
        };
      })
      .filter((entry) => entry.kind !== "separator" && entry.kind !== "header");
    const combined = batch(entries);
    // An ellipsis entry opens a dialog for one service; don't open one per selected row.
    if (groups.length > 1 && combined.label?.endsWith("…")) combined.disabled = true;
    if (entries.some((entry) => entry.submenu)) {
      combined.submenu = commonMenu(entries.map((entry) => (entry.disabled ? [] : (entry.submenu ?? []))));
    }
    return [combined];
  });
}

export function selectionMenu(selection: Located[], providers: readonly ServiceProviderContribution[]): MenuItem[] {
  const groups = selection.map(({ item, provider }) => providers.find((p) => p.id === provider)?.menu?.(item) ?? []);
  const batched = soleProvider(selection, providers)?.batchMenu?.(selection.map((s) => s.item)) ?? [];
  const own =
    groups.length === 1
      ? groups[0]!
      : commonMenu(groups).map((item) => {
          const key = menuKey(item);
          return (key && batched.find((entry) => menuKey(entry) === key)) || item;
        });
  const extra = contributed(selection, providers, (c, services) => c.menu?.(services));
  return extra.length ? [...own, ...(own.length ? [{ kind: "separator" } as const] : []), ...extra] : own;
}
