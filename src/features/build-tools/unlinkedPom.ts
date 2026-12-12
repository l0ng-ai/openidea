import { useProject } from "@/platform/project";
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
  const discover = useProject((s) => s.settings?.languages?.java?.maven?.autoDiscover !== false);
  if (!discover || !pom || !suggestsLoadingPom(pom, skipped)) return null;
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
  // Resolve folder and file aliases once per menu so linked POMs stay hidden.
  const menuPoms = new WeakMap<MenuGroupContext, string>();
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
        const path = ctx.paths.length === 1 ? ctx.paths[0] : null;
        if (!path) return;
        const folder = ctx.dirs?.[0];
        const pom = folder ? `${path.replace(/\/$/, "")}/pom.xml` : path;
        if (!unlinkedPom(pom)) return;
        const [kind, canonical] = await Promise.all([
          folder ? call(commands.fsEntryKind(pom)) : "file",
          call(commands.fsCanonicalize(pom)),
        ]);
        if (kind === "file") menuPoms.set(ctx, canonical);
      },
      items: (_menu, ctx) => {
        if (ctx.paths.length !== 1) return [];
        const path = menuPoms.get(ctx) ?? (ctx.dirs?.[0] ? null : ctx.paths[0]);
        if (!path || !unlinkedPom(path)) return [];
        return [{ kind: "action", action: "maven.addFileAsProject", arg: { path }, label: "Add as Maven Project" }];
      },
    }),
  ];
  return () => disposers.forEach((d) => d());
}
