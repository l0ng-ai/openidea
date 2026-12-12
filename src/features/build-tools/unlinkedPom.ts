import { registerActions } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import {
  registerEditorBanner,
  registerMenuGroup,
  type EditorBanner,
  type MenuGroupContext,
} from "@/workbench/contributions";
import { addPomAsProject, skipPom, suggestsLoadingPom, unlinkedPom, useBuild } from "./store";

/** The model is only loaded for a trusted project, so an untrusted one never shows this. */
function useUnlinkedPomBanner(path: string): EditorBanner | null {
  const pom = useBuild((s) => (s.model && !s.loading ? unlinkedPom(path) : null));
  const skipped = useBuild((s) => s.settings.skippedPoms);
  if (!pom || !suggestsLoadingPom(pom, skipped)) return null;
  return {
    text: "This Maven project is not loaded",
    actions: [
      { label: "Load Maven Project", run: () => void addPomAsProject(path) },
      { label: "Skip", run: () => skipPom(pom) },
    ],
  };
}

/** Add as Maven Project (project view) and the banner above an unlinked `pom.xml`. */
export function registerUnlinkedPom(): () => void {
  // A folder's pom.xml found while preparing a menu, kept for that menu only.
  const folderPoms = new WeakMap<MenuGroupContext, string>();
  const disposers = [
    registerEditorBanner({ id: "maven.unlinkedPom", order: 20, useBanner: useUnlinkedPomBanner }),
    registerActions([
      {
        id: "maven.addFileAsProject",
        title: "Add as Maven Project",
        category: "Maven",
        icon: "plus",
        hidden: true,
        when: "projectOpen && !workspaceOpen",
        run: async ({ arg }) => {
          const path = (arg as { path?: unknown } | undefined)?.path;
          if (typeof path === "string") await addPomAsProject(path);
        },
      },
    ]),
    registerMenuGroup({
      id: "maven.addFileAsProject",
      menus: ["projectView"],
      order: 30,
      prepare: async (_menu, ctx) => {
        const dir = ctx.paths.length === 1 && ctx.dirs?.[0] ? ctx.paths[0]! : null;
        const pom = dir && `${dir.replace(/\/$/, "")}/pom.xml`;
        if (!dir || !pom || !unlinkedPom(pom)) return;
        if ((await call(commands.fsEntryKind(pom)).catch(() => null)) === "file") folderPoms.set(ctx, pom);
      },
      items: (_menu, ctx) => {
        const { paths, dirs } = ctx;
        if (dirs?.[0]) {
          const pom = folderPoms.get(ctx);
          if (!pom || !unlinkedPom(pom)) return [];
          return [
            { kind: "action", action: "maven.addFileAsProject", arg: { path: pom }, label: "Load Maven Project" },
          ];
        }
        const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
        if (!path || !unlinkedPom(path)) return [];
        return [{ kind: "action", action: "maven.addFileAsProject", arg: { path }, label: "Add as Maven Project" }];
      },
    }),
  ];
  return () => disposers.forEach((d) => d());
}
