/**
 * The IDEA-style shell (Islands): title bar, tool window stripes and island
 * panels around the editor area on the frame background, status bar, and the
 * overlay layer. Without an open project the welcome view replaces the frame,
 * or, editing loose files (LightEdit), a frame with the editor only.
 */
import { useSyncExternalStore } from "react";
import { useEditorRegistry } from "@/editor/api";
import { Breadcrumbs } from "@/editor/core";
import { basename, useProject } from "@/platform/project";
import {
  cancelRemoteConnect,
  openingDisplayName,
  openingDisplayPath,
  remoteLocation,
  remoteStageLabel,
  useRemote,
  useRemoteProgress,
} from "@/platform/remote";
import { isTauri } from "@/platform/ipc";
import { useWindowGroup } from "@/platform/windowGroups";
import { isUntitledUri, untitledTitle } from "@/platform/virtualDocs";
import { useT, useTx } from "@/platform/i18n";
import { Button, ProgressBar, T } from "@/ui";
import logo from "@/assets/openidea-logo.svg";
import { useDistractionFree } from "./distractionFree";
import { useFormFactor } from "@/platform/formFactor";
import { MobileShell } from "./mobile/MobileShell";
import { EditorArea } from "./EditorArea";
import { OverlayHost } from "./OverlayHost";
import { subscribeTabColors, tabColorOverride, tabColorVars, tabColorsVersion } from "./tabColors";
import { StatusBar } from "./StatusBar";
import { TitleBar } from "./TitleBar";
import { WindowGroupTabs } from "./WindowGroupTabs";
import { useApplyTheme } from "./theme";
import { ToolWindowLayout } from "./toolwindows/ToolWindows";
import { Welcome } from "./Welcome";
import { WindowResizeHandles } from "./WindowResizeHandles";
import { ProgressSlot, progressFraction, useContributions, useStandaloneEditor } from "./contributions";
import styles from "./Workbench.module.css";

/** View › Appearance switches (`appearance.showMainToolbar`, `appearance.showStatusBar`), shown by default. */
function useAppearanceFlag(key: "showMainToolbar" | "showStatusBar"): boolean {
  return useProject((s) => s.settings?.appearance?.[key] !== false);
}

/** Where View › Appearance › Navigation Bar puts the file path breadcrumbs. */
type NavigationBarPosition = "top" | "statusBar" | "hidden";
function useNavigationBarPosition(): NavigationBarPosition {
  const position = useProject((s) => s.settings?.appearance?.navigationBar);
  // Nothing loaded yet, or a malformed value: match the backend default (`statusBar`).
  return position === "top" || position === "statusBar" || position === "hidden" ? position : "statusBar";
}

/** LightEdit: editor tabs only; no tool windows, toolbar widgets or project status items. */
function LightEditFrame({ title }: { title?: string }) {
  const path = useEditorRegistry((s) => s.active?.ctx.path);
  const distractionFree = useDistractionFree((s) => s.active);
  const statusBar = useAppearanceFlag("showStatusBar");
  const name = path ? (isUntitledUri(path) ? untitledTitle(path) : basename(path)) : "LightEdit";
  return (
    <>
      <TitleBar lightEdit compact={distractionFree} title={title ?? name} />
      <main className={styles.lightEdit} data-light-edit>
        <div className={styles.lightEditIsland}>
          <EditorArea />
        </div>
      </main>
      {!distractionFree && statusBar && <StatusBar lightEdit />}
    </>
  );
}

function ProjectOpening({ path }: { path: string }) {
  const t = useT();
  const tx = useTx();
  const remoteProgress = useRemoteProgress((s) => (s.location === path ? s.progress : null));
  const restricted = useProject((s) => s.openingRestricted);
  const label = t("app.project.opening", { name: openingDisplayName(path) });
  const displayPath = openingDisplayPath(path);
  const stage = remoteProgress ? tx(remoteStageLabel(remoteProgress.stage)) : null;
  const fraction = progressFraction(remoteProgress?.fraction);
  const stageText = stage && (fraction === null ? stage : `${stage} ${Math.round(fraction * 100)}%`);
  const bar = remoteProgress ? (
    <ProgressBar value={fraction} className={styles.openingRemoteProgress} aria-label={stageText ?? label} />
  ) : (
    <ProgressBar className={styles.openingProgress} aria-label={label} />
  );
  const onCancel = () => {
    const closeTab = !useProject.getState().project && useWindowGroup.getState().tabs.length > 1;
    cancelRemoteConnect();
    if (closeTab && isTauri()) {
      void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().close()).catch(() => {});
    }
  };
  return (
    <div className={styles.opening} data-project-opening>
      <TitleBar />
      <WindowGroupTabs />
      <div className={styles.openingBody} role="status" aria-label={label}>
        <div className={styles.openingBrand} aria-hidden="true">
          <img className={styles.openingLogo} src={logo} alt="" draggable={false} />
          <span>OpenIDEA</span>
        </div>
        {restricted ? (
          bar
        ) : (
          <ProgressSlot
            surface="project-opening"
            snapshot={{ title: label, message: stage, fraction, done: false }}
            ariaLabel={stageText ?? label}
            fallback={bar}
          />
        )}
        <div className={styles.openingTitle}>{label}</div>
        {stageText && <div className={styles.openingStage}>{stageText}</div>}
        <div className={styles.openingPath} title={displayPath}>
          {displayPath}
        </div>
        {remoteProgress && (
          <Button size="small" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        )}
      </div>
    </div>
  );
}

export function Workbench() {
  useApplyTheme();
  useSyncExternalStore(subscribeTabColors, tabColorsVersion);
  const banners = useContributions((s) => s.workbenchBanners);
  const project = useProject((s) => s.project);
  const lightEdit = useProject((s) => s.lightEdit);
  const standaloneTitle = useStandaloneEditor((s) => s.title);
  const openingPath = useProject((s) => s.openingPath);
  const remoteTarget = useRemote((s) => s.session?.target ?? null);
  const root = project?.root ?? null;
  const distractionFree = useDistractionFree((s) => s.active);
  const mainToolbar = useAppearanceFlag("showMainToolbar");
  const statusBar = useAppearanceFlag("showStatusBar");
  const navBarPosition = useNavigationBarPosition();
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const frame = project ? styles.framed : lightEdit || standaloneTitle ? styles.lightEditFrame : undefined;
  const tintName = openingPath ? openingDisplayName(openingPath) : project?.name;
  const tintRoot = openingPath ?? (remoteTarget && root ? remoteLocation(remoteTarget, root) : root);

  return (
    <div
      className={frame ? `${styles.workbench} ${frame}` : styles.workbench}
      data-project-frame=""
      style={tintName ? tabColorVars(tintName, tintRoot ? tabColorOverride(tintRoot) : null) : undefined}
    >
      <div className={styles.content} inert={openingPath !== null} aria-hidden={openingPath ? true : undefined}>
        {project && phone ? (
          <MobileShell />
        ) : project ? (
          <>
            <TitleBar compact={distractionFree || !mainToolbar} />
            {!distractionFree && navBarPosition === "top" && <Breadcrumbs className={styles.navigationBar} />}
            {!distractionFree && <WindowGroupTabs />}
            {[...banners.values()].map(({ id, component: Banner }) => (
              <Banner key={id} />
            ))}
            <ToolWindowLayout key={root} editor={<EditorArea />} />
            {!distractionFree && statusBar && <StatusBar />}
          </>
        ) : lightEdit || standaloneTitle ? (
          <LightEditFrame title={standaloneTitle ?? undefined} />
        ) : (
          <Welcome />
        )}
      </div>
      {openingPath && <ProjectOpening key={openingPath} path={openingPath} />}
      <OverlayHost />
      <WindowResizeHandles />
    </div>
  );
}
