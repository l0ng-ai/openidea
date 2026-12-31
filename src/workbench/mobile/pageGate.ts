import { useFormFactor } from "@/platform/formFactor";
import { toolWindowOfPage, useMobileShell } from "./store";

/** Whether the user sees `toolWindow`: always true where tool windows share the screen. */
function pageShown(toolWindow: string): boolean {
  if (useFormFactor.getState().formFactor !== "phone") return true;
  const { page, gitView } = useMobileShell.getState();
  return toolWindowOfPage(page, gitView, () => true) === toolWindow;
}

export interface PageGate {
  /** Loads now, or when the page is next shown. */
  request(): void;
  /** A request waits for the page. */
  waiting(): boolean;
  /** Drops a waiting request. */
  cancel(): void;
  dispose(): void;
}

/**
 * Holds a tool window's own loading back on a phone until its page is shown: More starts every
 * feature to list its tool windows, and what each one reads crosses the phone's link.
 */
export function pageGate(toolWindow: string, load: () => void): PageGate {
  let waiting = false;
  const flush = () => {
    if (!waiting || !pageShown(toolWindow)) return;
    waiting = false;
    load();
  };
  const offs = [useMobileShell.subscribe(flush), useFormFactor.subscribe(flush)];
  return {
    request() {
      waiting = true;
      flush();
    },
    waiting: () => waiting,
    cancel() {
      waiting = false;
    },
    dispose() {
      waiting = false;
      offs.forEach((off) => off());
    },
  };
}
