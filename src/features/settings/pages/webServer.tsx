/**
 * Web Server: sign-in credentials and bind options for `openidea-server --web`,
 * plus the desktop-embedded server's status and Start/Stop buttons.
 * Global only; the server reads them from the global settings.toml on startup.
 */
import { useEffect, useId, useState } from "react";
import { executeActionOrThrow, getAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri, onIdeEvent, type WebServerStatus } from "@/platform/ipc";
import { Button, Input, T } from "@/ui";
import { Row } from "../components/Form";
import { useSetting } from "../components/context";
import type { PageSpec } from "./spec";
import styles from "./WebServer.module.css";
import { TOOLS_GROUP } from "./tools";

function useStatus(): [WebServerStatus | null, () => void] {
  const [status, setStatus] = useState<WebServerStatus | null>(null);
  const [loads, setLoads] = useState(0);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    const load = () =>
      void call(commands.webServerStatus()).then(
        (s) => live && setStatus(s),
        () => undefined,
      );
    load();
    // Start/Stop and settings Apply both report a new status; a webServer key
    // change (port, host, credentials) reloads the row too.
    const offStatus = onIdeEvent("webServerStatusChanged", load);
    const offSettings = onIdeEvent("settingsChanged", (e) => {
      if (!e.key || e.key.startsWith("webServer")) load();
    });
    return () => {
      live = false;
      offStatus();
      offSettings();
    };
  }, [loads]);
  return [status, () => setLoads((n) => n + 1)];
}

function ServerControl() {
  const tx = useTx();
  const [status, reload] = useStatus();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status) return null;
  const running = status.running;
  // Binding keeps the narrowing for the callbacks below.
  const url = status.url;
  const toggle = () => {
    setPending(true);
    setError(null);
    const done = () => {
      setPending(false);
      reload();
    };
    // The throwing variant surfaces the backend's rejection (a failed start
    // shows its message instead of a silent "Stopped"); a missing action
    // (the feature that registers it is absent) keeps its own message.
    const id = running ? "webServer.stop" : "webServer.start";
    if (!getAction(id)) {
      setError(running ? tx("Stop Web Server is unavailable") : tx("Start Web Server is unavailable"));
      setPending(false);
      return;
    }
    void executeActionOrThrow(id)
      .then(done)
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        setPending(false);
        reload();
      });
  };
  return (
    <>
      <Row label="Status">
        <span className={status.error ? styles.error : styles.status}>
          {status.error
            ? tx`Failed to start: ${status.error}`
            : running
              ? tx`Running on ${status.url ?? ""}`
              : tx("Stopped")}
        </span>
      </Row>
      <Row label="">
        <Button variant={running ? undefined : "primary"} size="small" disabled={pending} onClick={toggle}>
          <T>{running ? "Stop Web Server" : "Start Web Server"}</T>
        </Button>
        {error && (
          <span className={styles.error} role="alert">
            {error}
          </span>
        )}
      </Row>
      {running && url && (
        <Row label="URL">
          <Input mono readOnly className={styles.url} value={url} aria-label="URL" />
          <Button size="small" onClick={() => void call(commands.webOpen(url, null)).catch(() => undefined)}>
            <T>Open in Browser</T>
          </Button>
        </Row>
      )}
      {running && (
        <p role="note" className={styles.note}>
          <T>Settings changes take effect the next time the server starts.</T>
        </p>
      )}
      {running && (
        <p role="note" className={styles.note}>
          <T>
            While the server runs, the app keeps running in the background with a tray icon, even with all windows
            closed
          </T>
        </p>
      )}
    </>
  );
}

function PasswordRow() {
  const id = useId();
  const tx = useTx();
  const [password, setPassword] = useSetting<string>("webServer.password", "global");
  const [draft, setDraft] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  return (
    <Row label="Password" htmlFor={id} hint={tx("Sign-in password for the web IDE. Default: user")}>
      <Input
        id={id}
        type={visible ? "text" : "password"}
        autoComplete="new-password"
        value={draft ?? password}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== null) setPassword(draft);
          setDraft(null);
        }}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? tx("Hide password") : tx("Show password")}
      >
        {visible ? tx("Hide") : tx("Show")}
      </button>
    </Row>
  );
}

function PortRow() {
  const id = useId();
  const tx = useTx();
  const [port, setPort] = useSetting<number | null>("webServer.port", "global");
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && parsePort(draft) === null;
  return (
    <Row
      label="Port"
      htmlFor={id}
      hint={
        invalid
          ? tx("Enter a port between 1 and 65535.")
          : port != null
            ? tx`Currently set to ${port}; default 8787`
            : tx("Used when --port and OPENIDEA_PORT are absent.")
      }
    >
      <Input
        id={id}
        inputMode="numeric"
        placeholder="8787"
        invalid={invalid}
        value={draft ?? (port == null ? "" : String(port))}
        onChange={(e) => {
          setDraft(e.target.value);
          const next = parsePort(e.target.value);
          if (e.target.value.trim() === "" || next !== null) setPort(next);
        }}
        onBlur={() => setDraft(null)}
      />
    </Row>
  );
}

function parsePort(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= 65535 ? value : null;
}

function HostRow() {
  const id = useId();
  const tx = useTx();
  const [host, setHost] = useSetting<string | null>("webServer.host", "global");
  const empty = host == null || host.trim() === "";
  return (
    <Row
      label="Host"
      htmlFor={id}
      hint={
        empty ? tx("Used when --host and OPENIDEA_HOST are absent.") : tx`Currently set to ${host}; default 127.0.0.1`
      }
    >
      <Input
        id={id}
        placeholder="127.0.0.1"
        value={host ?? ""}
        onChange={(e) => setHost(e.target.value.trim() === "" ? null : e.target.value)}
      />
    </Row>
  );
}

export const WEB_SERVER_PAGE: PageSpec = {
  id: "tools.webServer",
  title: "Web Server",
  group: TOOLS_GROUP,
  order: 606,
  keywords: [
    "web",
    "browser",
    "login",
    "credentials",
    "token",
    "headless",
    "openidea-server",
    "port",
    "host",
    "start",
    "stop",
    "status",
    "running",
  ],
  sections: [
    {
      title: "Server",
      options: [{ kind: "custom", label: "Web UI server", component: ServerControl }],
    },
    {
      title: "Sign-in",
      options: [
        {
          kind: "text",
          key: "webServer.username",
          label: "Username",
          hint: "Sign-in username for the web IDE. Default: user",
        },
        {
          kind: "custom",
          label: "Password",
          component: PasswordRow,
        },
        {
          kind: "text",
          key: "webServer.token",
          label: "Access token",
          hint: "Optional fixed token that also authenticates (?token= links and the Bearer header). With an empty token, the standalone server generates a per-run random token and prints its ?token= URL at startup.",
        },
      ],
    },
    {
      title: "Listener",
      options: [
        { kind: "custom", label: "Port", component: PortRow },
        { kind: "custom", label: "Host", component: HostRow },
      ],
    },
  ],
};
