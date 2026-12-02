/**
 * The version control tool window (Log, Console…). Its title and stripe icon name the
 * selected root's system: "Git" with the VCS icon, or "SVN" with Subversion's icon. In a
 * project with both, they follow the selected root, as the actions do.
 */
import { lazyComponent } from "@/ui";
import { registerToolWindow } from "@/workbench/contributions";
import { useVcs, vcsKindOf } from "./store";
import { vcsToolWindowIcon, vcsToolWindowTitle } from "./vcsKind";

// One component for every registration: a new title must not remount the window's content.
const component = lazyComponent<{ id: string }>(() => import("./GitLog").then((m) => m.GitToolWindow), {
  prefetch: true,
});
const headerContent = lazyComponent<{ id: string }>(() => import("./GitLog").then((m) => m.GitTabs));

/** Registers the tool window and keeps its title and icon on the selected root's system. */
export function registerVcsToolWindow(): () => void {
  let kind = vcsKindOf();
  let unregister = register(kind);
  const off = useVcs.subscribe(() => {
    const next = vcsKindOf();
    if (next === kind) return;
    kind = next;
    // The same id replaces the registration in place.
    unregister = register(kind);
  });
  return () => {
    off();
    unregister();
  };
}

function register(kind: ReturnType<typeof vcsKindOf>) {
  return registerToolWindow({
    id: "git",
    title: vcsToolWindowTitle(kind),
    icon: vcsToolWindowIcon(kind),
    anchor: "bottom",
    // Last of the bottom group, below Terminal and Problems, as in IDEA's stripe.
    order: 50,
    component,
    headerContent,
  });
}
