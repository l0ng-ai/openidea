/**
 * Sandboxed live MDX preview surface.
 *
 * Compiles the open `.mdx` document and its workspace / `tsconfig.json` / `node_modules`
 * imports on the workbench side, then evaluates the compiled module bundle inside an
 * opaque-origin `<iframe sandbox="allow-scripts">` (`FRAME_HOST_PATH` / `FRAME_CSP`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import guestBundleCode from "virtual:mdx-guest-bundle";
import { tx } from "@/platform/i18n";
import { isTauri, onIdeEvent } from "@/platform/ipc";
import { dispatchForwardedKey } from "@/platform/keymap";
import { isOpenable, openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import {
  MDX_FRAME_CSP,
  MDX_FRAME_HOST_PATH,
  SANDBOX_FRAME_TAG,
  sandboxFrameTheme,
  sandboxFrameUrl,
  type SandboxFrameTheme,
} from "@/platform/sandboxFrame";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import { Button, Dialog, IconButton, T } from "@/ui";
import { maybeEditorService } from "@/workbench/contributions";
import { invalidateMediaCache, previewRoots } from "../previewMedia";
import { MDX_FRAME_TAG, type MdxBundlePayload, type MdxPreviewError } from "./mdxTypes";
import { renderMermaidSvg } from "./mermaid";
import { isolatedMdx } from "./isolatedMdx";
import { resolveLink } from "./render";
import styles from "./Markdown.module.css";

const GUEST_STYLES = `
html[data-theme=light]{color-scheme:light}
html[data-theme=dark]{color-scheme:dark}
html,body{margin:0;padding:0;background:transparent;color:var(--openidea-fg);font-family:var(--openidea-font-ui,system-ui,sans-serif);font-size:var(--mdx-preview-font-size,14px);line-height:1.6}
#mdx-stage{padding:16px 28px 40vh;overflow-wrap:break-word}
body[data-mdx-mode="custom"] #mdx-stage{padding:0}
h1,h2,h3,h4,h5,h6{margin:1.2em 0 0.6em;color:var(--openidea-fg-strong);line-height:1.25}
h1{font-size:1.9em;padding-bottom:0.3em;border-bottom:1px solid var(--openidea-border)}
h2{font-size:1.5em;padding-bottom:0.3em;border-bottom:1px solid var(--openidea-border)}
h3{font-size:1.25em}
#mdx-mount > :first-child{margin-top:0}
p,ul,ol,blockquote,pre,table{margin:0 0 1em}
a{color:var(--openidea-link);text-decoration:none;cursor:pointer}
a:hover{text-decoration:underline}
code{font-family:var(--openidea-font-mono,monospace);font-size:0.9em;padding:0.1em 0.35em;border-radius:4px;background:var(--openidea-bg-elevated)}
pre{padding:10px 12px;border-radius:6px;background:var(--openidea-bg-elevated);overflow:auto;line-height:1.45}
pre code{padding:0;background:none;font-size:0.93em}
blockquote{margin:0 0 1em;padding:0.2em 1em;border-left:3px solid var(--openidea-border);color:var(--openidea-fg-muted)}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid var(--openidea-border);padding:6px 12px;text-align:left}
th{background:var(--openidea-bg-elevated);font-weight:600}
img,svg,video{max-width:100%}
video{display:block;height:auto;margin:0 0 1em;border-radius:6px;background:#000}
audio{display:block;width:100%;max-width:100%;margin:0 0 1em}
.w-full{width:100%}
.aspect-video{aspect-ratio:16/9}
.rounded-xl{border-radius:12px}
.rounded-lg{border-radius:8px}
.rounded-md{border-radius:6px}
.mdx-mermaid-output{margin:0 0 1em;overflow-x:auto;overflow-y:hidden;text-align:center}
.mdx-mermaid-output svg{display:block;margin:0 auto;max-width:100%;height:auto}
.mdx-mermaid-output[style*="--diagram-width"] svg{width:min(var(--diagram-width),100%)}
.mdx-mermaid-error{margin:-0.5em 0 1em;padding:6px 10px;border-left:3px solid var(--openidea-danger);border-radius:4px;background:var(--openidea-bg-elevated);color:var(--openidea-danger);font-family:var(--openidea-font-mono,monospace);font-size:0.88em;white-space:pre-wrap;text-align:left}
aside[data-mdx-callout]{margin:0 0 1em;padding:10px 14px;border:1px solid var(--openidea-border);border-left-width:4px;border-radius:6px;background:var(--openidea-bg-elevated)}
aside[data-mdx-callout="note"],aside[data-mdx-callout="info"]{border-left-color:var(--openidea-info)}
aside[data-mdx-callout="tip"],aside[data-mdx-callout="check"]{border-left-color:var(--openidea-success)}
aside[data-mdx-callout="warning"]{border-left-color:var(--openidea-warning)}
aside[data-mdx-callout="danger"]{border-left-color:var(--openidea-danger)}
[data-mdx-callout-title]{margin:0 0 4px;font-weight:600;color:var(--openidea-fg-strong)}
[data-mdx-cards]{display:grid;gap:12px;margin:0 0 1em;grid-template-columns:repeat(2,minmax(0,1fr))}
[data-mdx-cards="1"]{grid-template-columns:minmax(0,1fr)}
[data-mdx-cards="3"]{grid-template-columns:repeat(3,minmax(0,1fr))}
[data-mdx-cards="4"]{grid-template-columns:repeat(4,minmax(0,1fr))}
[data-mdx-card]{padding:12px 14px;border:1px solid var(--openidea-border);border-radius:6px;background:var(--openidea-bg-elevated)}
[data-mdx-card-title]{margin:0 0 4px;font-weight:600;color:var(--openidea-fg-strong)}
[data-mdx-steps]{counter-reset:mdx-step;margin:0 0 1em;padding-left:8px}
[data-mdx-step]{counter-increment:mdx-step;position:relative;padding:0 0 12px 30px;border-left:1px solid var(--openidea-border)}
[data-mdx-step]:last-child{border-left-color:transparent;padding-bottom:0}
[data-mdx-step]::before{content:counter(mdx-step);position:absolute;left:-11px;top:0;width:21px;height:21px;border-radius:50%;background:var(--openidea-bg-elevated);border:1px solid var(--openidea-border);display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:600}
[data-mdx-step-title]{margin:0 0 4px;font-weight:600;color:var(--openidea-fg-strong)}
[data-mdx-tabs]{margin:0 0 1em;border:1px solid var(--openidea-border);border-radius:6px;overflow:hidden}
.mdx-guest-tabbar{display:flex;gap:2px;padding:4px 8px 0;background:var(--openidea-bg-elevated);border-bottom:1px solid var(--openidea-border)}
.mdx-guest-tabbar button{appearance:none;border:none;border-bottom:2px solid transparent;background:transparent;color:var(--openidea-fg-muted);padding:5px 10px;font:inherit;font-size:0.9em;cursor:pointer}
.mdx-guest-tabbar button.active{color:var(--openidea-fg-strong);border-bottom-color:var(--openidea-accent);font-weight:600}
.mdx-guest-tabpanel{padding:10px 12px}
details{margin:0 0 0.75em;border:1px solid var(--openidea-border);border-radius:6px;padding:8px 12px;background:var(--openidea-bg-elevated)}
summary{font-weight:600;cursor:pointer;color:var(--openidea-fg-strong)}
[data-mdx-badge]{display:inline-block;padding:1px 7px;border-radius:999px;font-size:0.8em;font-weight:600;border:1px solid var(--openidea-border);background:var(--openidea-bg-elevated)}
[data-mdx-update]{margin:0 0 1.2em;padding:10px 14px;border-left:2px solid var(--openidea-accent);background:var(--openidea-bg-elevated);border-radius:0 6px 6px 0}
[data-mdx-update-head]{display:flex;align-items:baseline;gap:8px;margin:0 0 6px}
[data-mdx-update-head]>span{color:var(--openidea-fg-muted);font-size:0.9em}
[data-mdx-param]{margin:0 0 0.9em;padding-bottom:0.9em;border-bottom:1px solid var(--openidea-border)}
[data-mdx-param-head]{display:flex;align-items:center;gap:8px;margin:0 0 4px}
[data-mdx-param-head]>span{color:var(--openidea-fg-muted);font-size:0.9em}
`;

const FRAME_GESTURE_WINDOW_MS = 1500;

interface PendingExternalLink {
  href: string;
  destination: string;
}

function parseExternalLinkDisplay(rawUrl: string): PendingExternalLink | null {
  if (!isOpenable(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "mailto:") {
      const addr = parsed.pathname.trim();
      return {
        href: parsed.href,
        destination: addr ? `mailto:${addr}` : "mailto:",
      };
    }
    if (!parsed.host) return null;
    return {
      href: parsed.href,
      destination: `${parsed.protocol}//${parsed.host}`,
    };
  } catch {
    return null;
  }
}

function createChannelNonce(): string {
  const bytes = new Uint32Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (n) => n.toString(16).padStart(8, "0")).join("");
}

function buildGuestHtml(initialTheme: SandboxFrameTheme, fontSize: number, channelNonce: string): string {
  const safeScript = guestBundleCode.replace(/<\/(script)/gi, "<\\/$1");
  const varsStyle = Object.entries(initialTheme.vars)
    .filter(([k]) => k.startsWith("--openidea-"))
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
  const darkCls = initialTheme.dark ? ' class="dark"' : "";
  return [
    `<!doctype html><html${darkCls} data-theme="${initialTheme.dark ? "dark" : "light"}" style="${varsStyle};--mdx-preview-font-size:${fontSize}px">`,
    `<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${MDX_FRAME_CSP}">`,
    `<style>${GUEST_STYLES}</style></head>`,
    `<body><div id="mdx-stage"><div id="root"></div><div id="mdx-mount"></div></div>`,
    `<script>window.__OPENIDEA_MDX_NONCE__=${JSON.stringify(channelNonce)};</script>`,
    `<script>${safeScript}</script></body></html>`,
  ].join("");
}

export function MdxLivePreview({
  path,
  text,
  fontSize,
  onExitLive,
  nativeRevision,
  onReady,
}: {
  path: string;
  text: string;
  fontSize: number;
  onExitLive: () => void;
  nativeRevision?: number;
  onReady?: () => void;
}) {
  const isolated = nativeRevision !== undefined;
  const project = useProject((s) => s.project);
  const allowedRoots = useMemo(() => previewRoots(project, path), [path, project]);

  const frameRef = useRef<HTMLIFrameElement>(null);
  const portRef = useRef<MessagePort | null>(null);
  const guestReadyRef = useRef(false);
  const latestBundleRef = useRef<MdxBundlePayload | null>(null);
  const evalSeqRef = useRef(0);
  const fontSizeRef = useRef(fontSize);
  const pointerInFrameRef = useRef(false);
  const lastFramePointerDownAtRef = useRef(0);
  const usedClickIdsRef = useRef(new Set<number>());
  const dialogOpenRef = useRef(false);

  const [refreshTick, setRefreshTick] = useState(0);
  const [depCount, setDepCount] = useState(0);
  const [error, setError] = useState<MdxPreviewError | null>(null);
  const [pendingExternalLink, setPendingExternalLink] = useState<PendingExternalLink | null>(null);

  const themeSnap = useSyncExternalStore(subscribeTheme, themeKey, () => "");
  const [initialFrame] = useState(() => {
    const nonce = createChannelNonce();
    return { nonce, html: buildGuestHtml(sandboxFrameTheme(), fontSize, nonce) };
  });
  const initNonceRef = useRef<string | null>(initialFrame.nonce);
  const frameHostUrl = isTauri() ? sandboxFrameUrl(MDX_FRAME_HOST_PATH) : null;

  const recordFramePointerDown = useCallback(() => {
    pointerInFrameRef.current = true;
    lastFramePointerDownAtRef.current = Date.now();
  }, []);

  const dismissExternalDialog = useCallback(() => {
    lastFramePointerDownAtRef.current = 0;
    dialogOpenRef.current = false;
    setPendingExternalLink(null);
  }, []);

  const postToGuest = useCallback((payload: Record<string, unknown>, targetPort?: MessagePort) => {
    const activePort = portRef.current;
    if (!activePort) return;
    if (targetPort !== undefined && targetPort !== activePort) return;
    activePort.postMessage({ tag: MDX_FRAME_TAG, ...payload });
  }, []);

  useEffect(() => {
    fontSizeRef.current = fontSize;
  }, [fontSize]);

  useEffect(() => {
    const onHostInteraction = (ev: Event) => {
      if (ev.target !== frameRef.current) {
        lastFramePointerDownAtRef.current = 0;
        if (ev.type === "pointerdown" || ev.type === "mousedown") {
          pointerInFrameRef.current = false;
        }
      }
    };
    document.addEventListener("pointerdown", onHostInteraction, true);
    document.addEventListener("mousedown", onHostInteraction, true);
    document.addEventListener("keydown", onHostInteraction, true);
    return () => {
      document.removeEventListener("pointerdown", onHostInteraction, true);
      document.removeEventListener("mousedown", onHostInteraction, true);
      document.removeEventListener("keydown", onHostInteraction, true);
    };
  }, []);

  useEffect(() => {
    if (!guestReadyRef.current) return;
    postToGuest({ op: "theme", theme: sandboxFrameTheme(), fontSize });
  }, [themeSnap, fontSize, postToGuest]);

  useEffect(() => {
    if (isolated) {
      postToGuest({ op: "invalidateMedia" });
      return;
    }
    const offFs = onIdeEvent("fsChanged", () => {
      invalidateMediaCache();
      postToGuest({ op: "invalidateMedia" });
      setRefreshTick((n) => n + 1);
    });
    const offPatched = onIdeEvent("docPatched", () => setRefreshTick((n) => n + 1));
    return () => {
      offFs();
      offPatched();
    };
  }, [isolated, nativeRevision, postToGuest]);

  useEffect(() => {
    const seq = ++evalSeqRef.current;
    const timer = window.setTimeout(() => {
      const bundle = isolated
        ? isolatedMdx.bundle()
        : import("./mdxCompiler").then((mdx) =>
            mdx.resolveAndBundleMdx({ sourceText: text, entryPath: path, fs: mdx.createDefaultMdxFs(allowedRoots) }),
          );
      void bundle.then(
        (bundle) => {
          if (seq !== evalSeqRef.current) return;
          latestBundleRef.current = bundle;
          setDepCount(bundle.dependencyCount);
          setError(null);
          if (guestReadyRef.current) {
            postToGuest({ op: "evaluate", bundle, theme: sandboxFrameTheme(), fontSize: fontSizeRef.current });
          }
        },
        (err: unknown) => {
          if (seq !== evalSeqRef.current) return;
          const mdxErr: MdxPreviewError =
            err && typeof err === "object" && "kind" in err && "message" in err
              ? (err as MdxPreviewError)
              : { kind: "compile", message: err instanceof Error ? err.message : String(err), filePath: path };
          setError(mdxErr);
          onReady?.();
        },
      );
    }, 100);
    return () => window.clearTimeout(timer);
  }, [allowedRoots, isolated, nativeRevision, onReady, path, postToGuest, refreshTick, text]);

  useEffect(() => {
    const closeActivePort = () => {
      if (portRef.current) {
        portRef.current.onmessage = null;
        portRef.current.close();
        portRef.current = null;
      }
      guestReadyRef.current = false;
      usedClickIdsRef.current.clear();
      lastFramePointerDownAtRef.current = 0;
    };

    /** Whether the frame has the focus and the user just pressed a key or clicked in it. */
    const frameHasUserInput = () => {
      const frame = frameRef.current;
      if (!frame) return false;
      const host = frame.ownerDocument;
      const activation = host.defaultView?.navigator.userActivation;
      return host.activeElement === frame && host.hasFocus() && (!activation || activation.isActive);
    };

    const handlePortMessage = (activePort: MessagePort, e: MessageEvent) => {
      if (portRef.current !== activePort) return;
      const d = e.data as {
        tag?: unknown;
        op?: unknown;
        href?: unknown;
        clickId?: unknown;
        reqId?: unknown;
        src?: unknown;
        source?: unknown;
        key?: unknown;
        code?: unknown;
        metaKey?: unknown;
        ctrlKey?: unknown;
        altKey?: unknown;
        shiftKey?: unknown;
        error?: MdxPreviewError;
      } | null;
      if (!d || d.tag !== MDX_FRAME_TAG) return;

      if (d.op === "guestReady") {
        guestReadyRef.current = true;
        if (latestBundleRef.current) {
          postToGuest(
            {
              op: "evaluate",
              bundle: latestBundleRef.current,
              theme: sandboxFrameTheme(),
              fontSize: fontSizeRef.current,
            },
            activePort,
          );
        }
      } else if (d.op === "rendered") {
        setError(null);
        onReady?.();
      } else if (d.op === "runtimeError" && d.error) {
        setError(d.error);
        onReady?.();
      } else if (d.op === "openLink" && typeof d.href === "string" && typeof d.clickId === "number") {
        // Tie link authorisation to a single click in the current frame and request, used once.
        if (dialogOpenRef.current || usedClickIdsRef.current.has(d.clickId)) return;
        const hasFramePointer =
          pointerInFrameRef.current || Date.now() - lastFramePointerDownAtRef.current <= FRAME_GESTURE_WINDOW_MS;
        if (!hasFramePointer || !frameHasUserInput()) return;
        usedClickIdsRef.current.add(d.clickId);
        lastFramePointerDownAtRef.current = 0;

        const href = d.href;
        const target = resolveLink(path, href);
        if (target?.kind === "external") {
          const parsed = parseExternalLinkDisplay(target.url);
          if (parsed) {
            dialogOpenRef.current = true;
            setPendingExternalLink(parsed);
          }
          return;
        }
        if (isolated) {
          void isolatedMdx.workspaceLink(href).catch(() => {});
          return;
        }
        void import("./mdxCompiler")
          .then((mdx) => mdx.resolveMdxWorkspaceLink(mdx.createDefaultMdxFs(allowedRoots), path, href))
          .then((wsTarget) => {
            if (portRef.current !== activePort || !wsTarget) return;
            void maybeEditorService()?.openFile(wsTarget.path, {
              focus: true,
              ...(wsTarget.line !== undefined ? { selection: { line: wsTarget.line, col: 0 } } : {}),
            });
          });
      } else if (d.op === "resolveImage" && typeof d.reqId === "number" && typeof d.src === "string") {
        const reqId = d.reqId;
        const src = d.src;
        const image = isolated
          ? isolatedMdx.image(src)
          : import("./mdxCompiler").then((mdx) =>
              mdx.resolveMdxImageDataUrl(mdx.createDefaultMdxFs(allowedRoots), path, src),
            );
        void image.then(
          (resolved) => postToGuest({ op: "imageResolved", reqId, dataUrl: resolved }, activePort),
          () => postToGuest({ op: "imageResolved", reqId, dataUrl: null }, activePort),
        );
      } else if (d.op === "resolveMedia" && typeof d.reqId === "number" && typeof d.src === "string") {
        const reqId = d.reqId;
        const src = d.src;
        const media = isolated
          ? isolatedMdx.media(src)
          : import("./mdxCompiler").then((mdx) =>
              mdx.resolveMdxMediaBytes(mdx.createDefaultMdxFs(allowedRoots), path, src),
            );
        void media.then(
          (resolved) =>
            postToGuest(
              {
                op: "mediaResolved",
                reqId,
                bytes: resolved?.bytes ?? null,
                mime: resolved?.mime ?? null,
              },
              activePort,
            ),
          () => postToGuest({ op: "mediaResolved", reqId, bytes: null, mime: null }, activePort),
        );
      } else if (d.op === "keydown" && typeof d.key === "string" && typeof d.code === "string") {
        // The guest runs the document's own code, which can post a key at any time: it counts
        // only while the user is typing in the frame.
        if (frameRef.current && frameHasUserInput()) {
          dispatchForwardedKey(
            frameRef.current,
            {
              key: d.key,
              code: d.code,
              metaKey: d.metaKey === true,
              ctrlKey: d.ctrlKey === true,
              altKey: d.altKey === true,
              shiftKey: d.shiftKey === true,
            },
            false,
          );
        }
      } else if (d.op === "renderMermaid" && typeof d.reqId === "number" && typeof d.source === "string") {
        const reqId = d.reqId;
        void renderMermaidSvg(d.source).then(
          (result) => postToGuest({ op: "mermaidRendered", reqId, result }, activePort),
          (err: unknown) =>
            postToGuest(
              {
                op: "mermaidRendered",
                reqId,
                result: { error: err instanceof Error ? err.message : String(err) },
              },
              activePort,
            ),
        );
      }
    };

    const onWindowMessage = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return;
      const d = e.data as {
        tag?: unknown;
        nonce?: unknown;
        ready?: unknown;
        op?: unknown;
      } | null;
      if (!d) return;

      if (d.tag === SANDBOX_FRAME_TAG && d.ready === true) {
        closeActivePort();
        const nextNonce = createChannelNonce();
        initNonceRef.current = nextNonce;
        const nextDoc = buildGuestHtml(sandboxFrameTheme(), fontSizeRef.current, nextNonce);
        frameRef.current?.contentWindow?.postMessage({ tag: SANDBOX_FRAME_TAG, document: nextDoc }, "*");
        return;
      }

      if (
        d.tag === MDX_FRAME_TAG &&
        d.op === "guestHello" &&
        initNonceRef.current !== null &&
        d.nonce === initNonceRef.current
      ) {
        const handshakeNonce = initNonceRef.current;
        initNonceRef.current = null;
        closeActivePort();
        const channel = new MessageChannel();
        const activePort = channel.port1;
        portRef.current = activePort;
        activePort.onmessage = (portEv) => handlePortMessage(activePort, portEv);
        activePort.start();
        frameRef.current?.contentWindow?.postMessage(
          { tag: MDX_FRAME_TAG, nonce: handshakeNonce, op: "connect" },
          "*",
          [channel.port2],
        );
      }
    };

    window.addEventListener("message", onWindowMessage);
    if (!frameHostUrl && initNonceRef.current) {
      frameRef.current?.contentWindow?.postMessage(
        { tag: MDX_FRAME_TAG, nonce: initNonceRef.current, op: "helloPing" },
        "*",
      );
    }
    return () => {
      window.removeEventListener("message", onWindowMessage);
      closeActivePort();
    };
  }, [allowedRoots, frameHostUrl, isolated, onReady, path, postToGuest]);

  const locationSuffix =
    error?.line !== undefined ? `:${error.line}${error.column !== undefined ? `:${error.column}` : ""}` : "";

  return (
    <div className={styles.mdxLiveContainer}>
      <div className={styles.mdxBanner} role="status">
        <span className={styles.mdxBannerText}>
          <T>Running JSX in sandbox</T>
          {depCount > 0 && <span className={styles.mdxDepBadge}>{depCount}</span>}
        </span>
        <div className={styles.mdxBannerActions}>
          <IconButton
            icon="refresh"
            iconSize={14}
            size="small"
            title="Refresh MDX preview"
            onClick={async () => {
              if (isolated) await isolatedMdx.refresh().catch(() => {});
              invalidateMediaCache();
              postToGuest({ op: "invalidateMedia" });
              setRefreshTick((n) => n + 1);
            }}
          />
          <Button size="small" onClick={onExitLive}>
            <T>Safe Mode</T>
          </Button>
        </div>
      </div>

      {error && (
        <div className={styles.mdxErrorCard} role="alert">
          <div className={styles.mdxErrorHeader}>
            <span className={styles.mdxErrorBadge}>{tx("MDX Error")}</span>
            {error.filePath && (
              <span className={styles.mdxErrorLocation}>
                {error.filePath}
                {locationSuffix}
              </span>
            )}
          </div>
          <div className={styles.mdxErrorMessage}>{error.message}</div>
          {error.codeFrame && <pre className={styles.mdxErrorFrame}>{error.codeFrame}</pre>}
        </div>
      )}

      {frameHostUrl ? (
        <iframe
          ref={frameRef}
          className={clsx(styles.mdxFrame, error && styles.mdxFrameStale)}
          data-mdx-path={path}
          title={tx("MDX preview")}
          sandbox="allow-scripts"
          src={frameHostUrl}
          onPointerEnter={() => {
            pointerInFrameRef.current = true;
          }}
          onPointerLeave={() => {
            pointerInFrameRef.current = false;
          }}
          onPointerDown={recordFramePointerDown}
          onMouseDown={recordFramePointerDown}
        />
      ) : (
        <iframe
          ref={frameRef}
          className={clsx(styles.mdxFrame, error && styles.mdxFrameStale)}
          data-mdx-path={path}
          title={tx("MDX preview")}
          sandbox="allow-scripts"
          srcDoc={initialFrame.html}
          onLoad={() => {
            if (initNonceRef.current) {
              frameRef.current?.contentWindow?.postMessage(
                { tag: MDX_FRAME_TAG, nonce: initNonceRef.current, op: "helloPing" },
                "*",
              );
            }
          }}
          onPointerEnter={() => {
            pointerInFrameRef.current = true;
          }}
          onPointerLeave={() => {
            pointerInFrameRef.current = false;
          }}
          onPointerDown={recordFramePointerDown}
          onMouseDown={recordFramePointerDown}
        />
      )}

      <Dialog
        open={pendingExternalLink !== null}
        icon="warning"
        title="Open External Link?"
        onClose={dismissExternalDialog}
        buttons={[
          { label: "Cancel", role: "cancel", autoFocus: true },
          {
            label: "Open",
            role: "default",
            onClick: () => {
              const target = pendingExternalLink;
              dismissExternalDialog();
              if (target) {
                if (isolated) void isolatedMdx.openExternal(target.href).catch(() => {});
                else void openExternalUrl(target.href);
              }
            },
          },
        ]}
      >
        <p>
          <T>This MDX preview wants to open an external URL in your browser:</T>
        </p>
        {pendingExternalLink && (
          <>
            <p
              data-testid="mdx-external-link-destination"
              style={{ fontWeight: 600, fontSize: "1.05em", wordBreak: "break-all" }}
            >
              {pendingExternalLink.destination}
            </p>
            <p
              data-testid="mdx-external-link-full"
              style={{
                color: "var(--fg-muted)",
                wordBreak: "break-all",
                fontFamily: "var(--font-mono)",
                fontSize: "0.85em",
              }}
            >
              {pendingExternalLink.href}
            </p>
          </>
        )}
      </Dialog>
    </div>
  );
}
