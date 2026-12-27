/** Attach JavaScript Debugger configuration form: CDP endpoint and Android WebView tabs. */
import type { ReactNode } from "react";
import { choosePath } from "@/platform/choosePath";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { IconButton, Input, Tabs } from "@/ui";
import type { RunConfigFormProps } from "@/workbench/contributions";
import {
  ATTACH_ANDROID_WEBVIEW,
  ATTACH_CDP,
  attachTargetOf,
  cdpEndpointProblem,
  type AttachTargetKind,
} from "./attachJsModel";
import styles from "./attachJsForm.module.css";

function FormRow({
  label,
  error,
  hint,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className={styles.field}>
      <span className={styles.label}>{label}</span>
      <div className={styles.control}>
        {children}
        {error ? (
          <span className={styles.error} role="alert">
            {error}
          </span>
        ) : hint ? (
          <span className={styles.hint}>{hint}</span>
        ) : null}
      </div>
    </div>
  );
}

export function AttachJsForm({ config, errors, onChange }: RunConfigFormProps) {
  const tx = useTx();
  const params = config.params ?? {};
  const target = attachTargetOf(params);
  const root = useProject((s) => s.project?.root ?? null);

  const setParam = (key: string, value: string) => {
    const next = { ...params };
    if (value) next[key] = value;
    else delete next[key];
    onChange({ ...config, params: next });
  };

  const selectTarget = (id: string) => {
    const next: AttachTargetKind = id === ATTACH_ANDROID_WEBVIEW ? ATTACH_ANDROID_WEBVIEW : ATTACH_CDP;
    onChange({ ...config, params: { ...params, target: next } });
  };

  const endpoint = params.endpoint ?? "";
  const endpointError = errors.endpoint ?? (endpoint.trim() ? (cdpEndpointProblem(endpoint) ?? undefined) : undefined);
  const browseWebRoot = async () => {
    const picked = await choosePath({ directory: true, defaultPath: root ?? undefined });
    if (picked) setParam("webRoot", picked);
  };

  return (
    <div className={styles.root}>
      <Tabs
        className={styles.tabs}
        variant="compact"
        layout="fit"
        panelIdPrefix="attach-js"
        aria-label="Attach target"
        items={[
          { id: ATTACH_CDP, label: "CDP endpoint", text: "CDP endpoint" },
          { id: ATTACH_ANDROID_WEBVIEW, label: "Android WebView", text: "Android WebView" },
        ]}
        activeId={target}
        onSelect={selectTarget}
      />
      <div
        id={`attach-js-panel-${target}`}
        role="tabpanel"
        aria-labelledby={`attach-js-tab-${target}`}
        className={styles.panel}
      >
        {target === ATTACH_CDP ? (
          <FormRow
            label={tx("CDP endpoint")}
            error={tx(errors.endpoint ?? endpointError)}
            hint={tx("host:port, or a ws://.../devtools/page/... URL of a running CDP target")}
          >
            <Input
              mono
              value={endpoint}
              invalid={!!endpointError}
              placeholder={tx("e.g. 127.0.0.1:9222")}
              aria-label={tx("CDP endpoint")}
              onChange={(e) => setParam("endpoint", e.target.value)}
            />
          </FormRow>
        ) : (
          <>
            <FormRow
              label={tx("Device serial")}
              hint={tx(
                "Leave empty to use the title bar's device; otherwise an adb serial (e.g. emulator-5554 or phone serial)",
              )}
            >
              <Input
                mono
                value={params.serial ?? ""}
                placeholder={tx("Selected device")}
                aria-label={tx("Device serial")}
                onChange={(e) => setParam("serial", e.target.value)}
              />
            </FormRow>
            <FormRow
              label={tx("App / process")}
              hint={tx(
                "Limit discovery to this application id and its sub-processes; empty lists every debuggable WebView",
              )}
            >
              <Input
                mono
                value={params.process ?? ""}
                placeholder={tx("e.g. com.example.app")}
                aria-label={tx("App / process")}
                onChange={(e) => setParam("process", e.target.value)}
              />
            </FormRow>
          </>
        )}
        <FormRow label={tx("Page URL contains")} hint={tx("Only offer pages whose URL or title contains this text")}>
          <Input
            mono
            value={params.urlFilter ?? ""}
            placeholder={tx("Optional filter")}
            aria-label={tx("Page URL contains")}
            onChange={(e) => setParam("urlFilter", e.target.value)}
          />
        </FormRow>
        <FormRow
          label={tx("Web root")}
          hint={tx("Folder whose files the page serves; used to resolve scripts and source maps")}
        >
          <div className={styles.withButton}>
            <Input
              mono
              value={params.webRoot ?? ""}
              placeholder={tx("Project root")}
              aria-label={tx("Web root")}
              onChange={(e) => setParam("webRoot", e.target.value)}
            />
            <IconButton
              icon="folder-open"
              size="small"
              iconSize={14}
              title={tx("Browse for web root")}
              onClick={() => void browseWebRoot()}
            />
          </div>
        </FormRow>
      </div>
    </div>
  );
}
