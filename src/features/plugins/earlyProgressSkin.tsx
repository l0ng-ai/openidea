import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { useTx } from "@/platform/i18n";
import type { ProgressSurface } from "@/workbench/contributions/tasks";
import { pluginStartup } from "./pluginStartup";
import { ProgressSkin } from "./views/progressBar";

type SplashSurface = Extract<ProgressSurface, "settings-loading" | "project-opening">;

export function SettingsLoadingProgress({ fallback }: { fallback: ReactNode }) {
  const tx = useTx();
  return (
    <ProgressSkin
      surface="settings-loading"
      snapshot={{ title: tx("Loading…"), message: null, fraction: null, done: false }}
      fallback={fallback}
    />
  );
}

function SplashProgress({
  surface,
  done,
  onReadyChange,
}: {
  surface: SplashSurface;
  done: boolean;
  onReadyChange: (ready: boolean) => void;
}) {
  const tx = useTx();
  return (
    <ProgressSkin
      surface={surface}
      snapshot={{
        title: surface === "project-opening" ? tx("Opening the project…") : tx("Loading…"),
        message: null,
        fraction: done ? 1 : null,
        done,
      }}
      fallback={null}
      onReadyChange={onReadyChange}
    />
  );
}

/** Skins an existing splash without making startup wait for plugins. */
export function mountEarlyProgress(surface: SplashSurface) {
  const splash = document.getElementById("splash");
  const slot = splash?.querySelector(".splash-progress");
  if (!splash?.parentElement || !slot || splash.matches(".splash-out, .boot-error")) return;
  const plugins = pluginStartup();
  const host = document.createElement("span");
  host.className = "splash-progress-skin";
  slot.append(host);

  let ready = false;
  const onReadyChange = (next: boolean) => {
    if (next && !ready && (!splash.isConnected || splash.matches(".splash-out, .boot-error"))) return;
    ready = next;
    slot.toggleAttribute("data-skin-ready", next);
  };
  const root = createRoot(host, {
    onUncaughtError: (e) => {
      onReadyChange(false);
      console.warn("Splash progress skin failed to render", e);
    },
  });
  const render = (done: boolean) => root.render(<SplashProgress {...{ surface, done, onReadyChange }} />);
  const teardown = () => {
    observer.disconnect();
    window.removeEventListener("pagehide", teardown);
    root.unmount();
    onReadyChange(false);
    host.remove();
    plugins.disposeIfEarly();
  };
  const observer = new MutationObserver(() => {
    if (!splash.isConnected || splash.classList.contains("boot-error")) teardown();
    else if (splash.classList.contains("splash-out")) {
      if (!ready) teardown();
      else if (surface === "settings-loading") render(true);
    }
  });
  observer.observe(splash, { attributes: true, attributeFilter: ["class"] });
  observer.observe(splash.parentElement, { childList: true });
  window.addEventListener("pagehide", teardown, { once: true });
  render(false);
}
