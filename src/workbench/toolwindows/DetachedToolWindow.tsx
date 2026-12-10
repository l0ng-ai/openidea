import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Window as NativeWindow } from "@tauri-apps/api/window";
import { TauriEvent } from "@tauri-apps/api/event";
import { windowLabel } from "@/platform/auxWindow";
import { createPortal } from "react-dom";
import { installKeyboardDispatcher } from "@/platform/keymap";
import { tx } from "@/platform/i18n";
import { PopupDocument, registerPopupDocument } from "@/ui/popupDocument";
import { TooltipHost } from "@/ui/Tooltip";
import { notify } from "../notificationStore";
import { notifyFocusElement } from "../focus";
import { hideToolWindow, setToolWindowViewMode, useToolWindowLayout } from "./store";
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
  const popup = useRef<Window | null>(null);
  const request = useToolWindowLayout((s) => s.focusRequest);
  const scope = useToolWindowLayout((s) => s.scope);

  useLayoutEffect(() => {
    const home = dock.current!;
    home.append(surface);
    if (!mode) return;
    const serial = crypto.getRandomValues(new Uint32Array(1))[0];
    const child = window.open(
      new URL(`tool-window.html#${mode}-${serial}`, document.baseURI),
      "_blank",
      "popup,width=560,height=420",
    );
    const failed = () => {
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
      if (live) hideToolWindow(id);
    };
    const focus = () =>
      notifyFocusElement(
        surface.contains(child.document.activeElement)
          ? child.document.activeElement
          : surface.querySelector("[data-toolwindow]"),
      );
    let live = true;
    const owner = windowLabel();
    const native = owner
      ? NativeWindow.getByLabel(`toolwindow-${owner}-${serial}`).catch(() => null)
      : Promise.resolve(null);
    const stopClosed = native.then((w) =>
      live && w
        ? w.once(TauriEvent.WINDOW_DESTROYED, () => {
            if (live) close();
          })
        : undefined,
    );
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
      if (!root) {
        if (Date.now() - started > 10000) failed();
        return;
      }
      window.clearInterval(timer);
      const docRoot = child.document;
      const stopStyles = shareStyles(docRoot);
      const unregister = registerPopupDocument(docRoot);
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
      window.clearInterval(timer);
      window.removeEventListener("pagehide", closeChild);
      dispose?.();
      home.append(surface);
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
