/** Decompile / Show IL on the Assembly view's lead row (or the row a context menu passes). */
import type { Action } from "@/platform/actions";
import type { AssemblyNode } from "./model";

export const DECOMPILE = "dotnet.assembly.decompile";
export const SHOW_IL = "dotnet.assembly.showIl";
/** Context key while an Assembly view's tree has keyboard focus. */
export const ASSEMBLY_VIEW_FOCUS = "assemblyViewFocus";

export interface AssemblyViewHandle {
  lead(): AssemblyNode | null;
  open(node: AssemblyNode, il: boolean): void;
}

let active: AssemblyViewHandle | null = null;

/** `view` became the focused Assembly view; `null` (with the view going away) clears it. */
export function setActiveAssemblyView(view: AssemblyViewHandle | null, leaving?: AssemblyViewHandle): void {
  if (view || active === leaving) active = view;
}

const target = (arg: unknown): AssemblyNode | null =>
  arg && typeof arg === "object" && "kind" in arg ? (arg as AssemblyNode) : (active?.lead() ?? null);

const opens = (node: AssemblyNode | null, il: boolean) =>
  !!node && node.kind !== "namespace" && !(il && node.kind === "type" && node.type.forwardedTo);

export function assemblyActions(): Action[] {
  const action = (id: string, title: string, il: boolean): Action => ({
    id,
    title,
    category: "Navigate",
    keyWhen: ASSEMBLY_VIEW_FOCUS,
    enabled: ({ arg }) => !!active && opens(target(arg), il),
    run: ({ arg }) => {
      const node = target(arg);
      if (active && node && opens(node, il)) active.open(node, il);
    },
  });
  return [action(DECOMPILE, "Decompile", false), action(SHOW_IL, "Show IL", true)];
}
