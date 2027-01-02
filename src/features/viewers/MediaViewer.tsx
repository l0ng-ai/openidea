/**
 * Audio and video files, played by the webview with its own controls. The file is read in ranges
 * like the media of the MDX preview and played from a `blob:` URL (the CSP allows those for
 * media); for a format the webview can't decode, the toolbar opens the hex view or the
 * associated application.
 */
import { useEffect, useRef, useState } from "react";
import { executeAction, getAction } from "@/platform/actions";
import { canOpenWithSystemApp } from "@/platform/fileManager";
import { useCanPhoneDownload } from "@/platform/phoneDownload";
import { isVirtualUri } from "@/platform/virtualDocs";
import { tx } from "@/platform/i18n";
import { editorService, type EditorInput } from "@/workbench/contributions";
import { IconButton, T } from "@/ui";
import { binaryInput, formatDuration, formatSize, type MediaInputData } from "./fileKinds";
import { loadMediaUncached, mediaMime } from "./previewMedia";
import { useForwardFocus } from "./forwardFocus";
import { loadError } from "./loadError";
import styles from "./Viewers.module.css";

const OPEN_WITH_APP = "project.openWithAssociatedApp";

interface Metadata {
  duration: number;
  width: number;
  height: number;
}

export function MediaViewer({ input }: { input: EditorInput }) {
  const path = input.path!;
  const tabKey = input.key;
  const data = input.data as MediaInputData | undefined;
  // Known from the extension before the file is read, so the element (and its focus) stays the same.
  const video = mediaMime(path)?.startsWith("video/") ?? false;
  const [src, setSrc] = useState<string | null>(null);
  const [size, setSize] = useState(data?.size ?? 0);
  const [error, setError] = useState<string | null>(null);
  const [unplayable, setUnplayable] = useState(false);
  const [meta, setMeta] = useState<Metadata | null>(null);
  const [reload, setReload] = useState(0);
  const canDownloadToPhone = useCanPhoneDownload();
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  useForwardFocus(mediaRef);

  useEffect(() => {
    let url: string | null = null;
    let current = true;
    loadMediaUncached(path)
      .then(({ bytes, mime }) => {
        if (!current) return;
        url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
        setSize(bytes.byteLength);
        setSrc(url);
      })
      .catch((e: unknown) => current && setError(loadError(tabKey, e)));
    return () => {
      current = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [tabKey, path, reload]);

  const details = [video ? tx("Video") : tx("Audio"), formatSize(size)];
  if (meta && video && meta.width) details.push(`${meta.width}×${meta.height}`);
  if (meta && Number.isFinite(meta.duration)) details.push(formatDuration(meta.duration));

  const name = path.slice(path.lastIndexOf("/") + 1);

  const props = {
    ref: mediaRef,
    className: video ? styles.video : styles.audio,
    src: src ?? undefined,
    controls: true,
    preload: "metadata" as const,
    "aria-label": name,
    onLoadedMetadata: () => {
      const el = mediaRef.current;
      if (el) setMeta({ duration: el.duration, width: el.videoWidth ?? 0, height: el.videoHeight ?? 0 });
    },
    onError: () => src && setUnplayable(true),
  };

  return (
    <div className={styles.root}>
      <div className={styles.toolbar} role="toolbar" aria-label={tx("Media player")}>
        <IconButton
          icon="refresh"
          size="small"
          title="Reload from Disk"
          onClick={() => {
            setError(null);
            setUnplayable(false);
            setMeta(null);
            setSrc(null);
            setReload((n) => n + 1);
          }}
        />
        {canDownloadToPhone && !isVirtualUri(path) && getAction("file.downloadToPhone") && (
          <IconButton
            icon="download"
            size="small"
            title="Download"
            onClick={() => void executeAction("file.downloadToPhone", path)}
          />
        )}
        <span className={styles.info}>{src ? details.join(" · ") : formatSize(size)}</span>
        <div className={styles.spacer} />
        <button
          type="button"
          className={styles.textButton}
          onClick={() => void editorService().openInput(binaryInput(path, { size, binary: true, tooLarge: false }))}
        >
          <T>Open as Hex</T>
        </button>
        {/* The Project view's action: same shortcut, Search Everywhere entry and Restricted Mode error. */}
        {canOpenWithSystemApp() && getAction(OPEN_WITH_APP) && (
          <button type="button" className={styles.textButton} onClick={() => void executeAction(OPEN_WITH_APP, path)}>
            <T>Open in Associated Application</T>
          </button>
        )}
      </div>
      {error ? (
        <div className={styles.message}>{tx`Cannot read the file: ${error}`}</div>
      ) : unplayable ? (
        <div className={styles.message}>
          <T>This format can't be played here</T>
        </div>
      ) : (
        <div className={styles.mediaStage}>{video ? <video {...props} /> : <audio {...props} />}</div>
      )}
    </div>
  );
}
