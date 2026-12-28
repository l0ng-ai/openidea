/**
 * Shared model of the Attach JavaScript Debugger configuration: its two target kinds
 * (a manual CDP endpoint or a running Android WebView) and the params each kind validates.
 */
import type { RunConfigTypeField } from "@/workbench/contributions";

export const JS_ATTACH = "js-attach";

export const ATTACH_CDP = "cdp";
export const ATTACH_ANDROID_WEBVIEW = "android-webview";

export type AttachTargetKind = typeof ATTACH_CDP | typeof ATTACH_ANDROID_WEBVIEW;

type Params = Readonly<Record<string, string>>;

export function attachTargetOf(params: Params): AttachTargetKind {
  return params.target === ATTACH_ANDROID_WEBVIEW ? ATTACH_ANDROID_WEBVIEW : ATTACH_CDP;
}

/** Why `value` is not a CDP endpoint (`host:port`, `http(s)://…` or `ws(s)://…`), or null. */
export function cdpEndpointProblem(value: string): string | null {
  const v = value.trim();
  if (!v) return "CDP endpoint is required";
  if (/\s/.test(v)) return "Enter a CDP endpoint without spaces";
  if (v.includes("://")) {
    let url: URL;
    try {
      url = new URL(v);
    } catch {
      return "Enter a valid CDP endpoint URL";
    }
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
      return "CDP endpoint must use http(s):// or ws(s)://";
    }
    if (!url.hostname) return "CDP endpoint needs a host";
    return null;
  }
  const match = /^(\[[^\]]+\]|[^:/\s]+):(\d+)$/.exec(v);
  if (!match) return "Enter a CDP endpoint as host:port, e.g. 127.0.0.1:9222";
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return "CDP endpoint port must be between 1 and 65535";
  }
  return null;
}

export const attachJsFields: readonly RunConfigTypeField[] = [
  { key: "target", label: "Target" },
  {
    key: "endpoint",
    label: "CDP endpoint",
    mono: true,
    required: true,
    visible: (p) => attachTargetOf(p) === ATTACH_CDP,
    validate: (v) => cdpEndpointProblem(v),
    hint: "host:port, or a ws://…/devtools/page/… URL of a running CDP target",
  },
  {
    key: "serial",
    label: "Device serial",
    mono: true,
    placeholder: "Selected device",
    hint: "Leave empty to use the title bar's device; otherwise an adb serial (e.g. emulator-5554 or phone serial)",
  },
  {
    key: "process",
    label: "App / process",
    mono: true,
    placeholder: "e.g. com.example.app",
    hint: "Limit discovery to this application id and its sub-processes; empty lists every debuggable WebView",
  },
  {
    key: "urlFilter",
    label: "Page URL contains",
    mono: true,
    hint: "Only offer pages whose URL or title contains this text",
  },
  {
    key: "webRoot",
    label: "Web root",
    mono: true,
    placeholder: "Project root",
    hint: "Folder whose files the page serves; used to resolve scripts and source maps",
  },
];
