import { useEffect, useRef, useState } from "react";
import { call, commands, isTauri } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";

/** Live native state, not a preference or a new Settings instance. */
export function useSettingsPin() {
  const available = isTauri();
  const [pinned, setPinned] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const changing = useRef(false);

  useEffect(() => {
    if (!available) return;
    const sync = () => {
      if (changing.current) return;
      const seq = ++revision.current;
      void call(commands.windowSettingsPin(null)).then(
        (actual) => {
          if (seq === revision.current) setPinned(actual);
        },
        () => {
          if (seq === revision.current) setPinned(null);
        },
      );
    };
    sync();
    // A hidden webview can load before its native owner is attached. Refresh
    // on the first focus and subsequent activations, ignoring obsolete reads.
    window.addEventListener("focus", sync);
    return () => {
      ++revision.current;
      changing.current = false;
      window.removeEventListener("focus", sync);
    };
  }, [available]);

  async function toggle() {
    if (pinned === null || changing.current || !available) return;
    changing.current = true;
    const seq = ++revision.current;
    setBusy(true);
    try {
      const actual = await call(commands.windowSettingsPin(!pinned));
      if (seq === revision.current) setPinned(actual);
    } catch (e) {
      if (seq !== revision.current) return;
      notifications().notify({ level: "error", title: "Cannot change Settings window pin", body: String(e) });
      // A native error may occur after a partial change. Re-read the real
      // owner instead of presenting an optimistic toggle.
      const actual = await call(commands.windowSettingsPin(null)).catch(() => null);
      if (seq === revision.current) setPinned(actual);
    } finally {
      if (seq === revision.current) {
        changing.current = false;
        setBusy(false);
      }
    }
  }

  return { available, pinned, busy, toggle };
}
