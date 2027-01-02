/** Loads the change popup when a gutter marker first opens it. */
import { setHunkPopupHooks, showHunkPopup } from "./gutter";

export function installHunkPopup(): () => void {
  let disposed = false;
  let uninstall: (() => void) | undefined;
  setHunkPopupHooks({
    open: (view, hunk, path, at) => {
      const { doc } = view.state;
      void import("./HunkPopup").then((popup) => {
        if (disposed) return;
        uninstall ??= popup.installHunkPopup();
        // An edit made while it loaded moved the change: the next click finds it.
        if (view.state.doc === doc && view.dom.isConnected) showHunkPopup(view, hunk, path, at);
      });
    },
    docChanged: () => {},
  });
  return () => {
    disposed = true;
    if (uninstall) uninstall();
    else setHunkPopupHooks(null);
  };
}
