import { flushSync } from "react-dom";
import { reducedMotion } from "@/platform/motion";
import "./phoneMotion.module.css";

export function phoneDetail(layer: HTMLElement): HTMLElement | undefined {
  const details = layer.querySelectorAll<HTMLElement>("[data-phone-detail]");
  return details[details.length - 1];
}

/** A tap can unmount the page immediately. Only its snapshot fades out, never a live focus trap. */
export function dismissPhoneSurface(surface: HTMLElement | null, close: () => void, back = false) {
  const root = document.documentElement;
  if (!surface || !document.startViewTransition || reducedMotion()) {
    close();
    return;
  }
  const target = back ? (phoneDetail(surface) ?? surface) : surface;
  // Ignore a second tap while this surface is waiting for its snapshot.
  if (target.style.viewTransitionName === "phone-surface") return;
  if (root.dataset.phoneExit) return close();
  root.dataset.phoneExit = back ? "back" : "dismiss";
  target.style.viewTransitionName = "phone-surface";
  const transition = document.startViewTransition(() => {
    target.style.removeProperty("view-transition-name");
    flushSync(close);
    // Validation or a confirmation can keep the dialog open.
    if (target.isConnected && !target.hidden) transition.skipTransition();
  });
  const clear = () => root.removeAttribute("data-phone-exit");
  void transition.finished.then(clear, clear);
}
