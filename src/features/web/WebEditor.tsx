/**
 * Text editor wrapper of HTML files: the browser bar at the top right (IDEA's
 * floating "open in browser" toolbar) and the built-in preview beside the
 * editor, served by the built-in server and reloaded when files are saved.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useEditorRegistry } from "@/editor/api";
import { onIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { FloatingToolbar, IconButton, SplitGroup, SplitHandle, SplitPanel } from "@/ui";
import {
  browserIcon,
  consumePreviewOnMount,
  isWebResource,
  loadBrowsers,
  openInBrowser,
  togglePreview,
  useBrowsers,
  usePendingWebPreview,
  useWebPreview,
  webUrl,
} from "./browsers";
import { useWebSettings } from "./settings";
import styles from "./Web.module.css";
import { tx } from "@/platform/i18n";

const RELOAD_DELAY = 250;

export function WebEditor({ path, tabId, children }: { path: string; tabId: string; children: ReactNode }) {
  const preview = useWebPreview((s) => !!s[tabId]);
  const pendingPreview = usePendingWebPreview((s) => !!s[ipcPath(path)]);
  const showBrowserPopup = useWebSettings((s) => s.showBrowserPopup);
  const browsers = useBrowsers((s) => s.list);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void loadBrowsers();
  }, []);
  useEffect(() => {
    if (!pendingPreview) return;
    consumePreviewOnMount(path);
    togglePreview(tabId, true);
  }, [pendingPreview, path, tabId]);
  const editorPane = (
    <div ref={ref} className={styles.editor}>
      {children}
      {showBrowserPopup && (
        <FloatingToolbar targetRef={ref} className={styles.browserBar} hideOnTyping={false} retentionMs={1500}>
          <div className={styles.actions} role="toolbar" aria-label={tx("Open in browser")}>
            <IconButton
              icon="eye"
              size="small"
              iconSize={16}
              action="web.togglePreview"
              actionArg={tabId}
              pressed={preview}
              title="Built-in Preview"
            />
            {browsers.map((b) => (
              <IconButton
                key={b.id}
                icon={browserIcon(b.id)}
                size="small"
                iconSize={16}
                title={b.name}
                onClick={() => void openInBrowser(path, b.id)}
              />
            ))}
          </div>
        </FloatingToolbar>
      )}
    </div>
  );
  if (!preview) return <div className={styles.split}>{editorPane}</div>;
  return (
    <div className={styles.split}>
      <SplitGroup
        orientation="horizontal"
        className={styles.group}
        storageKey="openidea.web.previewSplit"
        defaultLayout={{ editor: 50, preview: 50 }}
      >
        <SplitPanel id="editor" minSize="20%" style={{ overflow: "hidden" }}>
          {editorPane}
        </SplitPanel>
        <SplitHandle aria-label={tx("Resize HTML preview")} />
        <SplitPanel id="preview" minSize="20%" style={{ overflow: "hidden" }}>
          <WebPreview path={path} />
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}

function WebPreview({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seq, setSeq] = useState(0);
  const root = useProject((s) => s.project?.root ?? null);

  useEffect(() => {
    let live = true;
    webUrl(path).then(
      (u) => live && setUrl(u),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [path]);

  // Saved edits to the page or the project's web resources (scripts, styles, images) reload it;
  // other files (notes, sources the page doesn't load) leave its state alone.
  useEffect(() => {
    const scope = root ?? path.slice(0, path.lastIndexOf("/"));
    const affects = (p: string) => p === path || ((p.startsWith(scope + "/") || p === scope) && isWebResource(p));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reload = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setSeq((n) => n + 1), RELOAD_DELAY);
    };
    const offFs = onIdeEvent("fsChanged", (e) => {
      if ([...e.created, ...e.modified, ...e.removed].some(affects)) reload();
    });
    const offDirty = onIdeEvent("docDirty", (e) => {
      if (e.dirty) return;
      const saved = [...useEditorRegistry.getState().editors].find((ed) => ed.ctx.doc === e.doc)?.ctx.path;
      if (!saved || affects(saved)) reload();
    });
    return () => {
      clearTimeout(timer);
      offFs();
      offDirty();
    };
  }, [path, root]);

  if (error) return <div className={clsx(styles.preview, styles.message)}>{error}</div>;
  if (!url) return <div className={styles.preview} />;
  return (
    <iframe
      key={seq}
      className={styles.preview}
      title={tx("HTML preview")}
      src={url}
      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups"
    />
  );
}
