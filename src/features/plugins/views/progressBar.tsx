import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { evaluateWhen, useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import {
  provideProgressRenderer,
  registerProgressSkin,
  useProgressSkin,
  type ProgressSkinRegistration,
  type ProgressSlotProps,
  type ProgressSnapshot,
} from "@/workbench/contributions/tasks";
import { pluginsBackend } from "../backend";
import { defineUiPoint } from "../projection";
import { usePlugins } from "../store";
import { FRAME_TAG, frameTheme, frameThemeMessage } from "./frame";
import styles from "./progressBar.module.css";
import { onViewMessage } from "./viewStore";

interface ProgressBarDecl {
  id: string;
  width: number;
  height: number;
  when?: string | null;
}

function sameProgress(a: ProgressSnapshot | null, b: ProgressSnapshot | null) {
  return a?.title === b?.title && a?.message === b?.message && a?.fraction === b?.fraction && a?.done === b?.done;
}

function ProgressFrame({
  skin,
  url,
  hasCode,
  snapshot,
  source,
  fallback,
}: ProgressSlotProps & { skin: ProgressSkinRegistration; url: string; hasCode: boolean }) {
  const { pluginId, view, height } = skin;
  const frame = useRef<HTMLIFrameElement>(null);
  const latest = useRef(snapshot);
  const schedule = useRef<(() => void) | undefined>(undefined);
  const onLoad = useRef<(() => void) | undefined>(undefined);
  const documentVersion = useRef(0);
  const documentPort = useRef<MessagePort | null>(null);
  const [ready, setReady] = useState(false);
  const theme = useSyncExternalStore(subscribeTheme, themeKey, () => "");
  const postTheme = useCallback(() => {
    const t = frameTheme();
    t.vars["--openidea-reduce-motion"] = document.documentElement.hasAttribute("data-reduce-motion") ? "1" : "0";
    frame.current?.contentWindow?.postMessage(frameThemeMessage(t), "*", []);
  }, []);
  useEffect(postTheme, [theme, postTheme]);
  useLayoutEffect(() => () => documentPort.current?.close(), []);

  useLayoutEffect(() => {
    latest.current = snapshot;
    schedule.current?.();
  }, [snapshot]);

  useLayoutEffect(() => {
    const node = frame.current!;
    const post = (message: object, transfer: Transferable[] = []) =>
      node.contentWindow?.postMessage({ tag: FRAME_TAG, ...message }, "*", transfer);
    const get = () => (source ? source.get() : latest.current);
    let previous: ProgressSnapshot | null | undefined;
    let tick: number | undefined;
    let live = true;
    const queueProgress = () => {
      if (tick !== undefined) return;
      tick = requestAnimationFrame(() => {
        tick = undefined;
        const next = get();
        if (previous !== undefined && sameProgress(next, previous)) return;
        previous = next;
        post({ progress: next });
      });
    };
    schedule.current = queueProgress;
    const offSource = source?.subscribe(queueProgress);
    const pending: string[] = [];
    const offText = onViewMessage(
      pluginId,
      view,
      (text) => {
        if (documentVersion.current > 0) post({ text });
        else {
          if (pending.length >= 16) pending.shift();
          pending.push(text);
        }
      },
      { frame: true },
    );
    onLoad.current = () => {
      const version = ++documentVersion.current;
      setReady(false);
      previous = undefined;
      // The iframe's WindowProxy can change before the outgoing document's message arrives.
      const { port1, port2 } = new MessageChannel();
      documentPort.current?.close();
      documentPort.current = port1;
      port1.onmessage = () => {
        port1.close();
        if (documentVersion.current !== version) return;
        documentVersion.current++;
        setReady(false);
      };
      post({ progressDocument: version }, [port2]);
      postTheme();
      for (const text of pending.splice(0)) post({ text });
      queueProgress();
    };
    const onMessage = (event: MessageEvent) => {
      if (!node.contentWindow || event.source !== node.contentWindow) return;
      const m = event.data as {
        tag?: unknown;
        call?: unknown;
        op?: unknown;
        args?: { ready?: unknown; documentVersion?: unknown };
        text?: unknown;
      } | null;
      if (m?.tag !== FRAME_TAG) return;
      if (typeof m.call === "number" && typeof m.op === "string") {
        if (m.op === "progress.get") {
          previous = get();
          post({ reply: m.call, value: previous });
        } else if (m.op === "progress.ready") {
          if (!documentVersion.current || m.args?.documentVersion !== documentVersion.current) return;
          setReady(m.args.ready !== false);
          post({ reply: m.call, value: null });
        } else {
          post({ reply: m.call, error: "Request unavailable in a progress skin" });
        }
      } else if (hasCode && typeof m.text === "string") {
        const backend = pluginsBackend();
        const { text } = m;
        const version = documentVersion.current;
        void (async () => {
          if (backend.eventsReady && !(await backend.eventsReady())) return;
          if (!live || version !== documentVersion.current) return;
          await backend.viewEvent(pluginId, view, { kind: "message", text }, null, undefined);
        })().catch(() => {});
      }
    };
    window.addEventListener("message", onMessage);
    const observer = new MutationObserver(postTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-motion"] });
    return () => {
      live = false;
      schedule.current = undefined;
      onLoad.current = undefined;
      window.removeEventListener("message", onMessage);
      observer.disconnect();
      offText();
      offSource?.();
      if (tick !== undefined) cancelAnimationFrame(tick);
    };
  }, [hasCode, pluginId, view, source, postTheme]);

  return (
    <>
      {!ready && fallback}
      <span
        className={styles.skin}
        data-ready={ready}
        data-surface="status-bar"
        style={{ height, width: skin.width }}
        role={ready ? "progressbar" : undefined}
        aria-hidden={ready ? undefined : true}
        aria-label={ready ? snapshot.title : undefined}
        aria-valuemin={ready ? 0 : undefined}
        aria-valuemax={ready ? 100 : undefined}
        aria-valuenow={ready && snapshot.fraction !== null ? Math.round(snapshot.fraction * 100) : undefined}
      >
        <iframe
          ref={frame}
          className={styles.frame}
          data-plugin-webview={pluginId}
          title={view}
          sandbox="allow-scripts"
          inert
          aria-hidden="true"
          tabIndex={-1}
          src={`${url}${url.includes("?") ? "&" : "?"}openidea=progress`}
          onLoad={() => onLoad.current?.()}
        />
      </span>
    </>
  );
}

function SelectedSkin({ skin, ...props }: ProgressSlotProps & { skin: ProgressSkinRegistration }) {
  const { pluginId, view, width } = skin;
  const plugin = usePlugins((s) => s.plugins.find((p) => p.id === pluginId));
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void pluginsBackend()
      .webPageUrl(pluginId, view)
      .then(
        (next) => {
          if (live) setUrl(next);
        },
        () => {
          if (live) setUrl(null);
        },
      );
    return () => {
      live = false;
    };
  }, [pluginId, view, plugin]);

  return (
    <span className={styles.slot} style={{ width }}>
      {url ? (
        <ProgressFrame key={url} skin={skin} url={url} hasCode={plugin?.hasCode ?? false} {...props} />
      ) : (
        props.fallback
      )}
    </span>
  );
}

export function ProgressSkin(props: ProgressSlotProps) {
  const skin = useProgressSkin((s) => s.skin);
  const restricted = useProject((s) => s.project?.trusted === false);
  if (!skin || restricted) return props.fallback;
  return <SelectedSkin key={`${skin.pluginId}/${skin.view}`} skin={skin} {...props} />;
}

export function projectProgressBar(pluginId: string, decl: ProgressBarDecl): () => void {
  const eligible = () => evaluateWhen(decl.when ?? undefined);
  const skin = registerProgressSkin({ pluginId, view: decl.id, width: decl.width, height: decl.height }, eligible());
  const offContext = decl.when ? useContextKeys.subscribe(() => skin.setEligible(eligible())) : undefined;
  return () => {
    offContext?.();
    skin.dispose();
  };
}

export function defineProgressBarUiPoint(): () => void {
  const offPoint = defineUiPoint<ProgressBarDecl>("progressBar", {
    title: "Progress Bars",
    project: ({ pluginId, decl }) => projectProgressBar(pluginId, decl),
  });
  const offRenderer = provideProgressRenderer(ProgressSkin);
  return () => {
    offRenderer();
    offPoint();
  };
}
