/** Clear All for the output console that has the focus, whichever tool window or window it is in. */
import { useEffect, useEffectEvent, type RefObject } from "react";
import { registerAction } from "@/platform/actions";

interface ClearableConsole {
  element: HTMLElement;
  clear: () => void;
}

const consoles = new Set<ClearableConsole>();

const focusedConsole = () =>
  [...consoles].find(({ element }) => {
    const { activeElement } = element.ownerDocument;
    return element.ownerDocument.hasFocus() && !!activeElement && element.contains(activeElement);
  });

/** Lets `console.clearAll` clear the console in `ref` while the focus is in it. */
export function useClearableConsole(ref: RefObject<HTMLElement | null>, clear: (() => void) | undefined) {
  const onClear = useEffectEvent(() => clear?.());
  const clearable = !!clear;
  useEffect(() => {
    const element = ref.current;
    if (!element || !clearable) return;
    const entry = { element, clear: () => onClear() };
    consoles.add(entry);
    return () => void consoles.delete(entry);
  }, [ref, clearable]);
}

export function installClearConsoleAction(): () => void {
  return registerAction({
    id: "console.clearAll",
    title: "Clear All in Console",
    category: "Run",
    icon: "trash",
    keywords: ["clear console", "clear output"],
    enabled: () => !!focusedConsole(),
    run: () => focusedConsole()?.clear(),
  });
}
