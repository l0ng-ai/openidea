import { useLayoutEffect, type RefObject } from "react";
import { reducedMotion } from "@/platform/motion";

/**
 * A picture of `el` as it is now, to fade out where the closing surface was: the surface itself
 * goes at once, so focus, keys and clicks never wait. Null when there is nothing to animate.
 */
function takePicture(el: HTMLElement | null): (() => void) | null {
  if (!el || typeof el.animate !== "function" || reducedMotion()) return null;
  const { display, opacity, position } = getComputedStyle(el);
  if (display === "none" || opacity === "0") return null;
  const copy = el.cloneNode(true) as HTMLElement;
  if (position !== "fixed") {
    const { left, top, width, height } = el.getBoundingClientRect();
    Object.assign(copy.style, {
      position: "fixed",
      inset: `${top}px auto auto ${left}px`,
      width: `${width}px`,
      height: `${height}px`,
      margin: "0",
    });
  }
  // A copy starts unscrolled, which would leave a virtual list blank.
  const copies = [copy, ...copy.querySelectorAll("*")];
  const scrolled = [el, ...el.querySelectorAll("*")].flatMap((node, i) =>
    node.scrollTop || node.scrollLeft ? [{ to: copies[i]!, top: node.scrollTop, left: node.scrollLeft }] : [],
  );
  copy.inert = true;
  copy.setAttribute("aria-hidden", "true");
  copy.dataset.leaving = "";
  // Nothing may find the copy in place of a live element. Other roles stay: styles select by them.
  for (const node of copies) {
    node.removeAttribute("id");
    node.removeAttribute("data-popup");
    if (node.matches('[role="dialog"], [role="alertdialog"]')) node.removeAttribute("role");
    // A copied frame would load again.
    if (node.matches("iframe, video, audio")) node.remove();
  }
  return () => {
    document.body.append(copy);
    for (const { to, top, left } of scrolled) to.scrollTo({ top, left, behavior: "instant" });
    const remove = () => copy.remove();
    // `--dur-fast` and `--ease`.
    copy.animate({ opacity: 0 }, { duration: 80, easing: "cubic-bezier(0.2, 0, 0, 1)" }).finished.then(remove, remove);
  };
}

/** Fades out a picture of the element when the component unmounts. */
export function useExitFade(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(
    () => () => {
      const el = ref.current;
      const play = takePicture(el);
      // StrictMode runs this cleanup on mount too, when the element stays.
      if (play) queueMicrotask(() => !el!.isConnected && play());
    },
    [ref],
  );
}
