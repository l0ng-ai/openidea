import { useTabs } from "@/editor/core/controller";
import { call, commands } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { setFileDecorations, type FileDecoration } from "@/workbench/contributions";
import { pluginsBackend } from "./backend";
import { isLive, usePlugins } from "./store";

type Presentation = { title: string | null; tooltip: string | null };

/** One request per open path, shared by all panes. Discard late answers after invalidation. */
export class TabTitleCache {
  private entries = new Map<string, { answer?: Presentation | null }>();

  constructor(
    private readonly query: (path: string) => Promise<Presentation | null>,
    private readonly publish: (items: Map<string, FileDecoration>) => void,
  ) {}

  sync(paths: ReadonlySet<string>) {
    let changed = false;
    for (const path of this.entries.keys()) {
      if (!paths.has(path)) {
        this.entries.delete(path);
        changed = true;
      }
    }
    if (changed) this.update();
    for (const path of paths) {
      if (this.entries.has(path)) continue;
      const entry: { answer?: Presentation | null } = {};
      this.entries.set(path, entry);
      void this.query(path)
        .catch(() => null)
        .then((answer) => {
          if (this.entries.get(path) !== entry) return;
          entry.answer = answer;
          this.update();
        });
    }
  }

  invalidate(path: string | null = null) {
    if (path === null) this.entries.clear();
    else this.entries.delete(path);
    this.update();
  }

  private update() {
    const items = new Map<string, FileDecoration>();
    for (const [path, { answer }] of this.entries) {
      if (answer)
        items.set(path, {
          pluginTabTitle: answer.title ?? undefined,
          pluginTabTooltip: answer.tooltip ?? undefined,
        });
    }
    this.publish(items);
  }
}

export function startPluginTabTitles(): () => void {
  const cache = new TabTitleCache(
    (path) => call(commands.pluginEditorTabTitle(path)),
    (items) => setFileDecorations("plugin-tab-titles", items),
  );
  let root: string | null = null;
  let remoteSession = useRemote.getState().session;
  let providers = "";
  const sync = () => {
    const project = useProject.getState().project;
    const nextRoot = project?.trusted ? project.root : null;
    const nextRemote = useRemote.getState().session;
    const nextProviders = usePlugins
      .getState()
      .plugins.filter(
        (p) => p.enabled && isLive(p.status) && p.capabilities.some((c) => c.id === "project.read" && c.granted),
      )
      .flatMap((p) => {
        const decls = p.contributions.filter((c) => c.point === "editorTabTitles");
        return decls.length ? [JSON.stringify([p.id, p.version, decls])] : [];
      })
      .join("\n");
    if (root !== nextRoot || providers !== nextProviders || remoteSession !== nextRemote) {
      remoteSession = nextRemote;
      root = nextRoot;
      providers = nextProviders;
      cache.invalidate();
    }
    const paths = new Set<string>();
    if (root && providers) {
      for (const pane of Object.values(useTabs.getState().panes)) {
        for (const tab of pane.tabs) {
          if (tab.input.kind === "file" && tab.input.path && isSameOrInside(tab.input.path, root))
            paths.add(tab.input.path);
        }
      }
    }
    cache.sync(paths);
  };
  const disposers = [
    useTabs.subscribe(sync),
    useProject.subscribe(sync),
    useRemote.subscribe(sync),
    usePlugins.subscribe(sync),
    pluginsBackend().onEvent((event) => {
      if (event.type === "tabTitleProvidersChanged") cache.invalidate();
      else if (event.type === "tabTitlesChanged" && root === event.root) cache.invalidate(event.path);
      else return;
      sync();
    }),
  ];
  sync();
  return () => {
    for (const dispose of disposers) dispose();
    cache.invalidate();
  };
}
