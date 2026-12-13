import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Webview } from "@tauri-apps/api/webview";
import { Window as NativeWindow } from "@tauri-apps/api/window";
import { TauriEvent } from "@tauri-apps/api/event";
import { windowLabel } from "@/platform/auxWindow";
import { createPortal } from "react-dom";
import { installKeyboardDispatcher } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { clampZoom } from "@/platform/zoom";
import { tx } from "@/platform/i18n";
import { installFullscreenEscapeGuard } from "../fullscreenEscape";
import { PopupDocument, registerPopupDocument } from "@/ui/popupDocument";
import { prepareFrameMove } from "@/platform/popupFrame";
import { TooltipHost } from "@/ui/Tooltip";
import { notify } from "../notificationStore";
import { notifyFocusElement } from "../focus";
import {
  hideToolWindow,
  registerToolWindowMoveGuard,
  setToolWindowViewMode,
  toolWindowClosed,
  useToolWindowLayout,
} from "./store";
import styles from "./ToolWindows.module.css";

/** Lazy feature styles and changes of theme must reach already-open windows too. */
function shareStyles(doc: Document) {
  const base = doc.createElement("base");
  base.href = document.baseURI;
  doc.head.prepend(base);
  const sheets = new Map<Element, Element>();
  const sync = () => {
    for (const name of doc.documentElement.getAttributeNames()) {
      if (!document.documentElement.hasAttribute(name)) doc.documentElement.removeAttribute(name);
    }
    for (const attr of document.documentElement.attributes) doc.documentElement.setAttribute(attr.name, attr.value);
    const source = document.head.querySelectorAll("style, link[rel=stylesheet]");
    for (const [node, copy] of sheets) {
      if (!node.isConnected) {
        copy.remove();
        sheets.delete(node);
      }
    }
    for (const node of source) {
      const copy = sheets.get(node);
      if (!copy || !copy.isEqualNode(node)) {
        const next = node.cloneNode(true) as Element;
        if (copy) copy.replaceWith(next);
        else doc.head.append(next);
        sheets.set(node, next);
      }
    }
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true });
  observer.observe(document.documentElement, { attributes: true });
  return () => observer.disconnect();
}

/** Moves one live panel between documents so consoles and feature-local state survive re-docking. */
export function ToolWindowSurface({
  id,
  title,
  mode,
  children,
}: {
  id: string;
  title: string;
  mode?: "float" | "window";
  children: ReactNode;
}) {
  const dock = useRef<HTMLDivElement>(null);
  const [surface] = useState(() => {
    const el = document.createElement("div");
    el.className = styles.surface!;
    return el;
  });
  const [doc, setDoc] = useState(document);
  const [webview, setWebview] = useState<Webview | null>(null);
  const zoom = useProject((s) => (webview ? clampZoom(s.settings?.appearance?.zoom) : 100));
  useLayoutEffect(() => {
    if (webview) void webview.setZoom(zoom / 100).catch((e) => console.warn("cannot set tool window zoom", e));
  }, [webview, zoom]);
  const popup = useRef<Window | null>(null);
  const request = useToolWindowLayout((s) => s.focusRequest);
  const scope = useToolWindowLayout((s) => s.scope);
  const preparations = useRef(0);
  const priorInert = useRef(false);

  useLayoutEffect(
    () =>
      registerToolWindowMoveGuard(id, {
        prepare: async (signal, nextMode) => {
          // A popup that could not open leaves its frame in the original document.
          if (nextMode !== "float" && nextMode !== "window" && surface.ownerDocument === document) return;
          if (preparations.current++ === 0) {
            priorInert.current = surface.inert === true;
            surface.inert = true;
          }
          try {
            await Promise.all(
              [...surface.querySelectorAll<HTMLIFrameElement>("iframe[data-plugin-frame]")].map((frame) =>
                prepareFrameMove(frame, signal),
              ),
            );
          } finally {
            if (--preparations.current === 0) surface.inert = priorInert.current;
          }
        },
        failed: (error) => {
          console.warn("tool window move cancelled", error);
          notify({
            title: tx("Could not move tool window"),
            body: tx("The plugin could not preserve its view. The current window has been kept open. Try again."),
            level: "warning",
          });
        },
      }),
    [id, scope, surface],
  );

  useLayoutEffect(() => {
    const home = dock.current!;
    if (surface.parentElement !== home) home.append(surface);
    if (!mode) return;
    const serial = crypto.getRandomValues(new Uint32Array(1))[0];
    const child = window.open(
      new URL(`tool-window.html#${mode}-${serial}`, document.baseURI),
      "_blank",
      "popup,width=560,height=420",
    );
    let failure = false;
    const failed = () => {
      if (failure) return;
      failure = true;
      setToolWindowViewMode(id, "dockPinned");
      notify({ title: tx("Could not open tool window"), level: "warning" });
    };
    if (!child) {
      failed();
      return;
    }
    popup.current = child;
    let dispose: (() => void) | undefined;
    const close = () => {
      if (!live) return;
      if (surface.querySelector("iframe[data-plugin-frame]")) {
        notify({
          title: tx("Tool window closed unexpectedly"),
          body: tx("The window closed before its latest view could be preserved."),
          level: "warning",
        });
      }
      toolWindowClosed(id);
    };
    const focus = () =>
      notifyFocusElement(
        surface.contains(child.document.activeElement)
          ? child.document.activeElement
          : surface.querySelector("[data-toolwindow]"),
      );
    let live = true;
    const owner = windowLabel();
    const label = owner && `toolwindow-${owner}-${serial}`;
    let closeReady = !label;
    const native = label ? NativeWindow.getByLabel(label).catch(() => null) : Promise.resolve(null);
    const stopClosed = native.then((w) =>
      live && w
        ? w.once(TauriEvent.WINDOW_DESTROYED, () => {
            if (live) close();
          })
        : undefined,
    );
    const stopCloseRequest = native
      .then(async (w) => {
        if (!live) return;
        if (label && !w) throw new Error("The native tool window could not be found");
        const stop = w
          ? await w.onCloseRequested((event) => {
              event.preventDefault();
              if (live) hideToolWindow(id);
            })
          : undefined;
        closeReady = true;
        return stop;
      })
      .catch((error) => {
        console.warn("cannot guard tool window close", error);
        if (live) failed();
      });
    const closeChild = () => {
      live = false;
      void native.then((w) => w?.destroy()).catch(() => {});
      child.close();
    };
    const started = Date.now();
    // The first document is about:blank until the native host finishes navigation.
    const tick = () => {
      if (child.closed) {
        close();
        return;
      }
      if (dispose) return;
      const root = child.document.getElementById("tool-window");
      if (!root || !closeReady) {
        if (Date.now() - started > 10000) failed();
        return;
      }
      window.clearInterval(timer);
      const docRoot = child.document;
      if (label) {
        void Webview.getByLabel(label)
          .then((w) => {
            if (live) setWebview(w);
          })
          .catch((e) => console.warn("cannot find tool window webview", e));
      }
      const stopStyles = shareStyles(docRoot);
      const unregister = registerPopupDocument(docRoot);
      // macOS only, as the guard is. Its own tracking would ask about the project window that runs this script.
      let stopEscape = () => {};
      let stopResized: Promise<(() => void) | undefined> = Promise.resolve(undefined);
      if (usePlatform.getState().os === "macos") {
        // It opens windowed, even beside a full-screen project window; entering full screen resizes it.
        let fullscreen = false;
        let generation = 0;
        const syncFullscreen = () => {
          const gen = ++generation;
          void native
            .then((w) => w?.isFullscreen())
            .then((on) => {
              if (gen === generation) fullscreen = on === true;
            })
            .catch(() => {});
        };
        stopResized = native.then((w) => (live && w ? w.onResized(syncFullscreen) : undefined));
        syncFullscreen();
        // Before the dispatcher: it wraps the Escape the dispatcher sees.
        stopEscape = installFullscreenEscapeGuard(child, () => fullscreen);
      }
      const stopKeys = installKeyboardDispatcher(child);
      root.className = styles.detached!;
      root.append(surface);
      setDoc(child.document);
      child.addEventListener("focus", focus);
      child.document.addEventListener("focusin", focus);
      child.addEventListener("pagehide", close);
      surface.querySelector<HTMLElement>("[data-toolwindow]")?.focus();
      focus();
      dispose = () => {
        child.removeEventListener("pagehide", close);
        child.removeEventListener("focus", focus);
        docRoot.removeEventListener("focusin", focus);
        stopKeys();
        stopEscape();
        void stopResized.then((stop) => stop?.()).catch(() => {});
        unregister();
        stopStyles();
      };
    };
    const timer = window.setInterval(tick, 150);
    tick();
    window.addEventListener("pagehide", closeChild);
    return () => {
      live = false;
      void stopClosed.then((stop) => stop?.()).catch(() => {});
      void stopCloseRequest.then((stop) => stop?.()).catch(() => {});
      window.clearInterval(timer);
      window.removeEventListener("pagehide", closeChild);
      dispose?.();
      if (surface.parentElement !== home) home.append(surface);
      setWebview(null);
      setDoc(document);
      popup.current = null;
      closeChild();
    };
  }, [id, mode, scope, surface]);
  useLayoutEffect(() => {
    const child = popup.current;
    if (child && !child.closed && child.document === doc) child.document.title = title;
  }, [doc, title]);
  useLayoutEffect(() => {
    if (request?.id === id) popup.current?.focus();
  }, [request, id]);
  return (
    <div className={styles.surface} ref={dock}>
      {createPortal(
        <PopupDocument.Provider value={doc}>
          {children}
          {doc !== document && <TooltipHost />}
        </PopupDocument.Provider>,
        surface,
      )}
    </div>
  );
}
