/** Content of the native Settings window: title bar, page tree + page, buttons. */
import clsx from "clsx";
import { useEffect, useRef } from "react";
import { IconButton } from "@/ui";
import { useSettingsPin } from "./useSettingsPin";
import { OverlayHost } from "@/workbench/OverlayHost";
import { txPart, useTx } from "@/platform/i18n";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { TitleBar } from "@/workbench/TitleBar";
import { useApplyTheme } from "@/workbench/theme";
import { SettingsFooter, SettingsLayout, useSettingsTitle } from "../dialog/SettingsDialog";
import { useSettingsDialog } from "../model/staging";
import styles from "../dialog/SettingsDialog.module.css";

export function SettingsWindow() {
  useApplyTheme();
  const os = usePlatform((s) => s.os);
  const ownTitleBar = usePlatform((s) => s.overlayTitleBar || s.framelessTitleBar);
  const open = useSettingsDialog((s) => s.open);
  const pagesLoading = useSettingsDialog((s) => s.pagesLoading);
  const title = useSettingsTitle();
  // IDEA titles the window "Settings – <project>"; Settings for New Projects edits no project.
  const newProjects = useSettingsDialog((s) => s.newProjects);
  const projectName = useProject((s) => s.project?.displayName ?? s.project?.name);
  const tx = useTx();
  const ref = useRef<HTMLDivElement>(null);
  const { pinned, busy, toggle, available } = useSettingsPin();
  const pin = available && (
    <IconButton
      icon="pin"
      title={pinned ? "Unpin Settings" : "Pin Settings above IDE window"}
      pressed={pinned ?? undefined}
      disabled={busy || pinned === null}
      onClick={toggle}
    />
  );

  useEffect(() => {
    if (open && !pagesLoading) {
      ref.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
    }
  }, [open, pagesLoading]);

  return (
    <div ref={ref} className={clsx(styles.window, os === "linux" && styles.windowEdge)}>
      {/* macOS overlays traffic lights on it; Windows and Linux are frameless (tauri.<os>.conf.json). */}
      {ownTitleBar ? (
        <TitleBar
          minimal
          dialog
          minimize={pinned === false}
          dialogActions={pin}
          title={projectName && !newProjects ? tx`${txPart(title)} – ${projectName}` : title}
        />
      ) : (
        pin && <div className={styles.windowPin}>{pin}</div>
      )}
      {open && (
        <>
          <div className={styles.windowBody}>
            <SettingsLayout />
          </div>
          <div className={styles.windowFooter}>
            <SettingsFooter />
          </div>
        </>
      )}
      <OverlayHost />
    </div>
  );
}
