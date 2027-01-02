import { useVcs } from "./store";

/** Loads the Subversion side of the Git tool window with the project's first working copy: most have none. */
export function installSvnOnFirstUse(): () => void {
  let disposed = false;
  let stop: (() => void) | null = null;
  let loading = false;
  const check = () => {
    const { roots, kinds } = useVcs.getState();
    if (loading || !roots.some((root) => kinds[root] === "subversion")) return;
    loading = true;
    import("./svnDetection").then(
      ({ installSvnToolWindow }) => {
        if (disposed) return;
        off();
        stop = installSvnToolWindow();
      },
      () => (loading = false),
    );
  };
  const off = useVcs.subscribe(check);
  check();
  return () => {
    disposed = true;
    off();
    stop?.();
  };
}
