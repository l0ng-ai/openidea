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
import { remoteLocation, useRemote } from "@/platform/remote";
import { isUntitledUri, untitledTitle } from "@/platform/virtualDocs";
import { useT } from "@/platform/i18n";
import { ProgressBar } from "@/ui";
import logo from "@/assets/openidea-logo.png";
import { useDistractionFree } from "./distractionFree";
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
import { useContributions, useStandaloneEditor, maybeEditorService } from "./contributions";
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
  const activeKind = maybeEditorService()?.activeInput?.()?.kind;
  const distractionFree = useDistractionFree((s) => s.active);
  const statusBar = useAppearanceFlag("showStatusBar");
  const fallbackTitle = activeKind === "cli" ? "Terminal" : "LightEdit";
  const name = path ? (isUntitledUri(path) ? untitledTitle(path) : basename(path)) : fallbackTitle;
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
  const label = t("app.project.opening", { name: basename(path) || path });
  return (
    <div className={styles.opening} data-project-opening>
      <TitleBar />
      <WindowGroupTabs />
      <div className={styles.openingBody} role="status" aria-label={label}>
        <div className={styles.openingBrand} aria-hidden="true">
          <img className={styles.openingLogo} src={logo} alt="" draggable={false} />
          <span>OpenIDEA</span>
        </div>
        <ProgressBar className={styles.openingProgress} aria-label={label} />
        <div className={styles.openingTitle}>{label}</div>
        <div className={styles.openingPath} title={path}>
          {path}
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
  const distractionFree = useDistractionFree((s) => s.active);
  const mainToolbar = useAppearanceFlag("showMainToolbar");
  const statusBar = useAppearanceFlag("showStatusBar");
  const navBarPosition = useNavigationBarPosition();
  const frame = project ? styles.framed : styles.lightEditFrame;
  const tintName = openingPath ? basename(openingPath) || openingPath : project?.name;
  const tintRoot = openingPath ?? (remoteTarget && root ? remoteLocation(remoteTarget, root) : root);

  return (
    <div
      className={frame ? `${styles.workbench} ${frame}` : styles.workbench}
      data-project-frame=""
      style={tintName ? tabColorVars(tintName, tintRoot ? tabColorOverride(tintRoot) : null) : undefined}
    >
      <div className={styles.content} inert={openingPath !== null} aria-hidden={openingPath ? true : undefined}>
        {project ? (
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
      {openingPath && <ProjectOpening path={openingPath} />}
      <OverlayHost />
      <WindowResizeHandles />
    </div>
  );
}
