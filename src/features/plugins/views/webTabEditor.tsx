/**
 * Keyed plugin web editor tabs (`[[contributes.webTabs]]`, API 1.23):
 * one `EditorKindContribution` rendering a plugin's sandboxed web page per
 * `(pluginId, tabId, key)` with keep-alive, session restoration, trailing
 * unread/status dots, split placement, and visibility/close lifecycle events.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { tx, useTx } from "@/platform/i18n";
import { Badge, EmptyState, tooltipAttrs } from "@/ui";
import { maybeEditorService, usePaneShown, type EditorInput } from "@/workbench/contributions";
import { pluginsBackend } from "../backend";
import { errorText, usePlugins } from "../store";
import { WebView, type FrameWebTab, type ReviewSlot, type WebTabSnapshot } from "./WebView";
import { ChangeReview } from "./ChangeReview";
import styles from "./webTabEditor.module.css";
import {
  ensureWebTabState,
  getWebTabDecl,
  onWebTabMessage,
  registerWebTabSvgIcon,
  removeWebTab,
  resolveBuiltinTabIcon,
  resolveWebTabIconData,
  useWebTabDecls,
  useWebTabs,
  webTabDeclKey,
  type PluginWebTabInputData,
  type RegisteredWebTabDecl,
} from "./webTab";

function parseInputData(input: EditorInput): PluginWebTabInputData | null {
  const d = input.data as Partial<PluginWebTabInputData> | undefined;
  if (
    !d ||
    typeof d.pluginId !== "string" ||
    !d.pluginId ||
    typeof d.tabId !== "string" ||
    !d.tabId ||
    typeof d.key !== "string" ||
    !d.key ||
    typeof d.title !== "string"
  ) {
    return null;
  }
  return d as PluginWebTabInputData;
}

export function pluginWebTabTitle(input: EditorInput): string {
  const live = useWebTabs.getState().tabs[input.key];
  if (live) return live.title;
  const data = parseInputData(input);
  return data?.title || input.key;
}

export function pluginWebTabIcon(input: EditorInput): string {
  const live = useWebTabs.getState().tabs[input.key];
  const data = parseInputData(input);
  const pluginId = live?.pluginId ?? data?.pluginId;
  const tabId = live?.tabId ?? data?.tabId;

  const iconData = resolveWebTabIconData(live?.iconData);
  if (iconData) return iconData;

  const iconSvg = live?.iconSvg;
  if (pluginId && iconSvg) {
    const ext = registerWebTabSvgIcon(pluginId, iconSvg);
    if (ext) return ext;
  }

  const override = resolveBuiltinTabIcon(live ? live.icon : data?.icon);
  if (override) return override;

  if (pluginId && tabId) {
    const decl = getWebTabDecl(pluginId, tabId);
    if (decl) return decl.resolvedIcon;
  }
  return "plugin";
}

export function canNavigatePluginWebTab(input: EditorInput, open: boolean): boolean {
  if (open) return true;
  const data = parseInputData(input);
  if (!data) return false;
  const plugin = usePlugins.getState().plugins.find((p) => p.id === data.pluginId);
  if (!plugin?.enabled) return false;
  const decl = getWebTabDecl(data.pluginId, data.tabId);
  if (!decl) return false;
  return decl.decl.restorable !== false;
}

export function onClosePluginWebTab(input: EditorInput): void {
  const data = parseInputData(input);
  removeWebTab(input.key);
  if (!data) return;
  const plugin = usePlugins.getState().plugins.find((p) => p.id === data.pluginId);
  if (!plugin?.enabled || !plugin.hasCode) return;
  pluginsBackend()
    .viewEvent(data.pluginId, data.tabId, { kind: "tabClosed", key: data.key }, null)
    .catch((err: unknown) => console.warn(`plugin ${data.pluginId}: ${errorText(err)}`));
}

/** Trailing status dot or count pill in the tab strip (`views.open-web-tab` / `views.update-web-tab` / `views.set-web-tab-badge`). */
export function PluginWebTabTrailing({ input }: { input: EditorInput }) {
  const translate = useTx();
  const data = parseInputData(input);
  const live = useWebTabs((s) => s.tabs[input.key]);

  // Hydrate restored background tabs mounted in the tab strip so live badge updates apply
  // immediately even before the user switches focus to that tab.
  useEffect(() => {
    if (data) ensureWebTabState(input.key, data);
  }, [input.key, data]);

  const badge = live ? live.badge : (data?.badge ?? null);
  if (!badge || badge === "none") return null;
  const badgeText = live ? live.badgeText : (data?.badgeText ?? null);
  const label = (live ? live.badgeTooltip : data?.badgeTooltip) ?? translate("Unread activity");
  if (badgeText) {
    return (
      <span {...tooltipAttrs(label, undefined, true)} className={styles.badge}>
        <Badge tone={badge} className={styles.count}>
          {badgeText}
        </Badge>
      </span>
    );
  }
  return (
    <span {...tooltipAttrs(label, undefined, true)} className={styles.badge}>
      <Badge dot tone={badge}>
        {label}
      </Badge>
    </span>
  );
}

export function PluginWebTabEditor({ input }: { input: EditorInput }) {
  const data = parseInputData(input);
  const decl = useWebTabDecls((s) => (data ? s.decls[webTabDeclKey(data.pluginId, data.tabId)] : undefined));
  if (!data) {
    return <EmptyState title={tx("This plugin tab is no longer available")} />;
  }
  return (
    <PluginWebTabBody
      key={JSON.stringify([input.key, decl?.decl.reviewGeneration])}
      inputKey={input.key}
      data={data}
      decl={decl}
    />
  );
}

function PluginWebTabBody({
  inputKey,
  data,
  decl,
}: {
  inputKey: string;
  data: PluginWebTabInputData;
  decl?: RegisteredWebTabDecl;
}) {
  const shown = usePaneShown();
  const plugin = usePlugins((s) => s.plugins.find((p) => p.id === data.pluginId));
  const live = useWebTabs((s) => s.tabs[inputKey]);

  // Hydrate live state once when restored from persisted editor session.
  useEffect(() => {
    ensureWebTabState(inputKey, data);
  }, [inputKey, data]);

  const title = live?.title ?? data.title;
  const params = live ? live.params : (data.params ?? null);
  const hasCode = plugin?.hasCode ?? false;
  const enabled = plugin?.enabled ?? false;

  const snapshot = useMemo<WebTabSnapshot>(
    () => ({
      tabId: data.tabId,
      key: data.key,
      title,
      params,
      visible: shown,
    }),
    [data.tabId, data.key, title, params, shown],
  );

  const snapshotRef = useRef(snapshot);
  const [slot, setSlot] = useState<ReviewSlot | null>(null);
  const review = decl?.decl.review;
  const listenersRef = useRef(new Set<(state: WebTabSnapshot) => void>());

  useEffect(() => {
    snapshotRef.current = snapshot;
    for (const fn of listenersRef.current) fn(snapshot);
  }, [snapshot]);

  // Report visibility transitions to plugin code so it can prioritize syncing visible tabs.
  const lastVisibilityRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!enabled || !hasCode || !decl) return;
    if (lastVisibilityRef.current === shown) return;
    lastVisibilityRef.current = shown;
    pluginsBackend()
      .viewEvent(data.pluginId, data.tabId, { kind: "tabVisibility", key: data.key, visible: shown }, null)
      .catch((err: unknown) => console.warn(`plugin ${data.pluginId}: ${errorText(err)}`));
  }, [data.pluginId, data.tabId, data.key, enabled, hasCode, decl, shown]);

  const frameWebTab = useMemo<FrameWebTab>(
    () => ({
      key: data.key,
      // A resize must not replay a reveal after the user has selected another file.
      review: review
        ? (next) =>
            setSlot((prev) =>
              next && prev?.revision === next.revision && !next.revealFile
                ? { ...next, revealFile: prev.revealFile }
                : next,
            )
        : undefined,
      get: () => snapshotRef.current,
      close: () => {
        void maybeEditorService()?.closeInput?.(inputKey);
      },
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => void listenersRef.current.delete(listener);
      },
      onMessage: (listener) => onWebTabMessage(data.pluginId, data.tabId, data.key, listener),
      sendMessage: (text) => {
        if (!usePlugins.getState().plugins.find((p) => p.id === data.pluginId)?.hasCode) return;
        pluginsBackend()
          .viewEvent(data.pluginId, data.tabId, { kind: "tabMessage", key: data.key, text }, null)
          .catch((err: unknown) => console.warn(`plugin ${data.pluginId}: ${errorText(err)}`));
      },
    }),
    [data.pluginId, data.tabId, data.key, inputKey, review],
  );

  if (!enabled || !decl) {
    return <EmptyState title={tx("This plugin tab is no longer available")} />;
  }

  // Honour `keepAlive = false` by unmounting the frame while hidden behind another tab.
  if (decl.decl.keepAlive === false && !shown) {
    return null;
  }

  const frame = <WebView pluginId={data.pluginId} view={data.tabId} label={title} webTab={frameWebTab} />;
  if (!review) return frame;
  return (
    <div className={styles.reviewTab}>
      {frame}
      {slot && (
        <div
          className={styles.reviewSlot}
          hidden={!slot.width || !slot.height}
          style={{ top: slot.top, left: slot.left, width: slot.width, height: slot.height }}
        >
          <ChangeReview
            pluginId={data.pluginId}
            view={`tab:${data.tabId}:${slot.revision}:${data.key}`}
            label={title}
            embeddedTab={data.tabId}
            revealFile={slot.revealFile}
          />
        </div>
      )}
    </div>
  );
}
