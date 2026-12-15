/**
 * Tools › Web Server: start the web IDE server from the desktop app, plus the sign-in and
 * listener options it (and `openidea-server --web`) reads from the global settings.
 */
import { useEffect, useId, useState } from "react";
import { executeActionOrThrow } from "@/platform/actions";
import { useTx, VerbatimTextContext } from "@/platform/i18n";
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
    const off = onIdeEvent("webServerStatusChanged", load);
    return () => {
      live = false;
      off();
    };
  }, [loads]);
  return [status, () => setLoads((n) => n + 1)];
}

function ServerControl() {
  const tx = useTx();
  const [status, reload] = useStatus();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The browser workbench of `openidea-server --web` has no server of its own to start.
  if (!status) return null;
  const { running, url } = status;
  const toggle = () => {
    setPending(true);
    setFailure(null);
    void executeActionOrThrow(running ? "webServer.stop" : "webServer.start")
      .catch((e: unknown) => setFailure(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        setPending(false);
        reload();
      });
  };
  const state = running ? tx("Running") : status.error ? tx`Failed to start: ${status.error}` : tx("Not running");
  return (
    <>
      <Row label="Status">
        <div className={styles.buttons}>
          <span className={!running && status.error ? styles.error : styles.status}>{state}</span>
          <Button variant={running ? undefined : "primary"} size="small" disabled={pending} onClick={toggle}>
            <T>{running ? "Stop Web Server" : "Start Web Server"}</T>
          </Button>
        </div>
      </Row>
      {failure && failure !== status.error && (
        <p role="alert" className={styles.error}>
          {failure}
        </p>
      )}
      {running && url && (
        <Row label="URL" hint="Open in Browser signs in with this run's access token.">
          <div className={styles.buttons}>
            <Input mono readOnly className={styles.url} value={url} aria-label={tx("URL")} />
            <Button size="small" onClick={() => void call(commands.webServerOpen(null)).catch(() => undefined)}>
              <T>Open in Browser</T>
            </Button>
          </div>
        </Row>
      )}
      {running && (
        <p role="note" className={styles.note}>
          <T>
            Changes below take effect the next time the server starts. While the server runs, OpenIDEA keeps running
            after its last window closes.
          </T>
        </p>
      )}
    </>
  );
}

function UsernameRow() {
  const id = useId();
  const [username, setUsername] = useSetting<string>("webServer.username", "global");
  // The placeholder is the literal default username, not UI text: never translated.
  return (
    <Row label="Username" htmlFor={id}>
      <VerbatimTextContext.Provider value={true}>
        <Input
          id={id}
          autoComplete="off"
          placeholder="user"
          className={styles.field}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
      </VerbatimTextContext.Provider>
    </Row>
  );
}

function PasswordRow() {
  const id = useId();
  const [password, setPassword] = useSetting<string>("webServer.password", "global");
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Row label="Password" htmlFor={id} hint="Leave empty to sign in with the access token only.">
      <Input
        id={id}
        type="password"
        autoComplete="new-password"
        className={styles.field}
        value={draft ?? password}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== null) setPassword(draft);
          setDraft(null);
        }}
      />
    </Row>
  );
}

function PortRow() {
  const id = useId();
  const tx = useTx();
  const [port, setPort] = useSetting<number | null>("webServer.port", "global");
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && draft.trim() !== "" && parsePort(draft) === null;
  return (
    <Row label="Port" htmlFor={id} hint={invalid ? tx("Enter a port between 1 and 65535.") : undefined}>
      <Input
        id={id}
        inputMode="numeric"
        placeholder="8080"
        className={styles.port}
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
  const [host, setHost] = useSetting<string | null>("webServer.host", "global");
  return (
    <Row
      label="Host"
      htmlFor={id}
      hint="127.0.0.1 accepts connections from this computer only; 0.0.0.0 accepts them from other devices too."
    >
      <Input
        id={id}
        placeholder="127.0.0.1"
        className={styles.field}
        value={host ?? ""}
        onChange={(e) => setHost(e.target.value.trim() === "" ? null : e.target.value.trim())}
      />
    </Row>
  );
}

export const WEB_SERVER_PAGE: PageSpec = {
  id: "tools.webServer",
  title: "Web Server",
  group: TOOLS_GROUP,
  order: 606,
  keywords: ["web", "browser", "sign in", "password", "token", "headless", "openidea-server", "port", "host"],
  sections: [
    {
      title: "Server",
      options: [{ kind: "custom", label: "Status", component: ServerControl }],
    },
    {
      title: "Sign In",
      options: [
        { kind: "custom", label: "Username", component: UsernameRow },
        { kind: "custom", label: "Password", component: PasswordRow },
        {
          kind: "text",
          key: "webServer.token",
          label: "Access token",
          hint: "Accepted in ?token= links and the Bearer header. When empty, each start makes a new one.",
        },
      ],
    },
    {
      title: "Connection",
      options: [
        { kind: "custom", label: "Host", component: HostRow },
        { kind: "custom", label: "Port", component: PortRow },
      ],
    },
  ],
};
