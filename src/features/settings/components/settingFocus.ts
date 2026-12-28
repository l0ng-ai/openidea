import { useEffect, useRef, type RefObject } from "react";
import { useSettingsPageFocus } from "@/workbench/contributions";
import styles from "./SettingFocus.module.css";

const HIGHLIGHT_MS = 2200;

/**
 * When Settings was opened at `key` of this page (`page#key`, e.g. from a font zoom indicator's
 * gear): scrolls `ref` (or what `scrollTarget` returns) into view, marks it for a moment and
 * focuses what `focusTarget` finds in it.
 */
export function useSettingFocus(
  key: string,
  ref: RefObject<HTMLElement | null>,
  focusTarget: (root: HTMLElement) => HTMLElement | null | undefined,
  scrollTarget?: (root: HTMLElement) => HTMLElement,
): void {
  const { focus, consume } = useSettingsPageFocus();
  const targets = useRef({ focusTarget, scrollTarget });
  // The latest callbacks, kept off the render path: the focus effect below reads them.
  useEffect(() => {
    targets.current = { focusTarget, scrollTarget };
  });
  // Outlives the effect: consuming the focus runs it again, which must not end the highlight.
  const shown = useRef<{ root: HTMLElement; raf: number; timeout: number } | null>(null);
  const clear = () => {
    const current = shown.current;
    if (!current) return;
    cancelAnimationFrame(current.raf);
    window.clearTimeout(current.timeout);
    current.root.classList.remove(styles.focused!);
    shown.current = null;
  };
  useEffect(() => clear, []);
  useEffect(() => {
    if (focus !== key) return;
    const root = ref.current;
    if (!root) return;
    consume();
    clear();
    root.classList.add(styles.focused!);
    (targets.current.scrollTarget?.(root) ?? root).scrollIntoView({ block: "center", inline: "nearest" });
    const raf = requestAnimationFrame(() => targets.current.focusTarget(root)?.focus({ preventScroll: true }));
    const timeout = window.setTimeout(clear, HIGHLIGHT_MS);
    shown.current = { root, raf, timeout };
  }, [focus, key, ref, consume]);
}
