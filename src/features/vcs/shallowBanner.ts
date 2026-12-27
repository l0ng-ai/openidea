/**
 * The notice above annotations that come from a shallow clone, as IntelliJ shows it: Git blames
 * a boundary commit of the clone for lines whose real commit was not downloaded.
 */
import { create } from "zustand";
import { useEditorRegistry } from "@/editor/api";
import { clearBlameCache } from "@/editor/lsp/authorLens";
import { executeAction, registerActions } from "@/platform/actions";
import { projectLocation } from "@/platform/remote";
import { registerEditorBanner } from "@/workbench/contributions";
import { closeShallowNotice, useShallowAnnotations } from "./blame";
import { repoOf, useVcs } from "./store";

/** Projects where the notice was turned off, by location. */
const HIDDEN = "openidea.vcs.hideShallowAnnotations:";
const hiddenKey = (root: string | null) => HIDDEN + projectLocation(root);
/** By `hiddenKey`; read from localStorage until it is set here. */
const useHidden = create<Record<string, boolean>>(() => ({}));

function readHidden(key: string): boolean {
  try {
    return localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

export function activate(): () => void {
  const offActions = registerActions([
    {
      id: "vcs.hideShallowAnnotationsNotice",
      title: "Don't Show Again",
      category: "Git",
      hidden: true,
      run: () => {
        const key = hiddenKey(useVcs.getState().root);
        useHidden.setState({ [key]: true });
        try {
          localStorage.setItem(key, "1");
        } catch {
          // Stays off for this session.
        }
      },
    },
  ]);
  const offBanner = registerEditorBanner({
    id: "vcs.shallowAnnotations",
    useBanner: (path, tabId) => {
      const views = useShallowAnnotations((s) => s.views);
      const view = useEditorRegistry((s) => [...s.editors].find((e) => e.tabId === tabId && views.has(e.view))?.view);
      // None when the history came but annotating again failed, or the repository is gone.
      const repo = useVcs((s) => {
        const root = repoOf(path, s.roots);
        return root && s.heads[root]?.shallow ? root : null;
      });
      const key = useVcs((s) => hiddenKey(s.root));
      const hidden = useHidden((s) => s[key] ?? readHidden(key));
      if (!view || hidden) return null;
      return {
        text: "These annotations come from a shallow clone and may show the wrong commit and author.",
        level: "warning",
        actions: [
          ...(repo ? [{ label: "Fetch Full History", run: () => void executeAction("vcs.unshallow", { repo }) }] : []),
          { label: "Don't Show Again", run: () => void executeAction("vcs.hideShallowAnnotationsNotice") },
        ],
        dismiss: () => closeShallowNotice(view),
      };
    },
  });
  // The author hints above declarations are kept until a VCS change, and this one moves no ref.
  const offHeads = useVcs.subscribe((s, prev) => {
    if (s.heads === prev.heads) return;
    if (Object.entries(prev.heads).some(([root, head]) => s.heads[root] && s.heads[root].shallow !== head.shallow))
      clearBlameCache();
  });
  return () => {
    offHeads();
    useHidden.setState({}, true);
    offBanner();
    offActions();
  };
}
