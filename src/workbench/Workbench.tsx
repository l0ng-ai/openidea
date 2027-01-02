/**
 * The IDEA-style shell (Islands): title bar, tool window stripes and island
 * panels around the editor area on the frame background, status bar, and the
 * overlay layer. Without an open project the welcome view replaces the frame,
 * or, editing loose files (LightEdit), a frame with the editor only.
 */
import { useSyncExternalStore } from "react";
import { useEditorRegistry } from "@/editor/api";
import { lazyComponent } from "@/ui/lazy";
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
import { useAppIcon } from "@/platform/appIcon";
import { useDistractionFree } from "./distractionFree";
import { usePresentationMode } from "./presentationMode";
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
import { useContributions, useStandaloneEditor } from "./contributions";
import styles from "./Workbench.module.css";

const Breadcrumbs = lazyComponent(() => import("@/editor/core/view/StatusItems").then((m) => m.Breadcrumbs));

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

/** Distraction Free Mode and Presentation Mode hide the toolbar, navigation bar, project tabs and status bar. */
function useEditorOnly(): boolean {
  const distractionFree = useDistractionFree((s) => s.active);
  const presentation = usePresentationMode((s) => s.active);
  return distractionFree || presentation;
}

/** LightEdit: editor tabs only; no tool windows, toolbar widgets or project status items. */
function LightEditFrame({ title }: { title?: string }) {
  const path = useEditorRegistry((s) => s.active?.ctx.path);
  const editorOnly = useEditorOnly();
  const statusBar = useAppearanceFlag("showStatusBar");
  const name = path ? (isUntitledUri(path) ? untitledTitle(path) : basename(path)) : "LightEdit";
  return (
    <>
      <TitleBar lightEdit compact={editorOnly} title={title ?? name} />
      <main className={styles.lightEdit} data-light-edit>
        <div className={styles.lightEditIsland}>
          <EditorArea />
        </div>
      </main>
      {!editorOnly && statusBar && <StatusBar lightEdit />}
    </>
  );
}

function ProjectOpening({ path }: { path: string }) {
  const logo = useAppIcon();
  const t = useT();
  const tx = useTx();
  const remoteProgress = useRemoteProgress((s) => (s.location === path ? s.progress : null));
  const previews = useContributions((s) => s.openingPreviews);
  const label = t("app.project.opening", { name: openingDisplayName(path) });
  const displayPath = openingDisplayPath(path);
  const stageText = remoteProgress
    ? tx(remoteStageLabel(remoteProgress.stage)) +
      (remoteProgress.fraction == null ? "" : ` ${Math.round(remoteProgress.fraction * 100)}%`)
    : null;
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
      <div className={styles.openingMain}>
        {[...previews.values()].map(({ id, component: Preview }) => (
          <Preview key={id} location={path} />
        ))}
        <div className={styles.openingBody} role="status" aria-label={label}>
          <div className={styles.openingBrand} aria-hidden="true">
            <img className={styles.openingLogo} src={logo} alt="" draggable={false} />
            <span>OpenIDEA</span>
          </div>
          {remoteProgress ? (
            <ProgressBar
              value={remoteProgress.fraction}
              className={styles.openingRemoteProgress}
              aria-label={stageText ?? label}
            />
          ) : (
            <ProgressBar className={styles.openingProgress} aria-label={label} />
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
  const editorOnly = useEditorOnly();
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
            <TitleBar compact={editorOnly || !mainToolbar} />
            {!editorOnly && navBarPosition === "top" && <Breadcrumbs className={styles.navigationBar} />}
            {!editorOnly && <WindowGroupTabs />}
            {[...banners.values()].map(({ id, component: Banner }) => (
              <Banner key={id} />
            ))}
            <ToolWindowLayout key={root} editor={<EditorArea />} />
            {!editorOnly && statusBar && <StatusBar />}
          </>
        ) : lightEdit || standaloneTitle ? (
          <LightEditFrame title={standaloneTitle ?? undefined} />
        ) : (
          <Welcome />
        )}
      </div>
      {openingPath && <ProjectOpening path={openingPath} />}
      <OverlayHost showBalloons={!(project && phone)} />
      <WindowResizeHandles />
    </div>
  );
}
