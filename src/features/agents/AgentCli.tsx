import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentCliOffer, AgentCliUpdateResult, AgentProvider, RequestId } from "@/bindings";
import { executeAction, registerAction } from "@/platform/actions";
import { IpcError, isCancelled, nextRequestId } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { Button, ProgressBar, T } from "@/ui";
import type { CommandsBackend } from "./registry";
import styles from "./AgentList.module.css";

export function AgentCliInstall({
  id,
  command,
  backend,
  installed,
}: {
  id: string;
  command: string;
  backend: CommandsBackend;
  installed: (moveFocus: boolean) => Promise<void>;
}) {
  const active = useRef<RequestId | null>(null);
  const controls = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const install = useCallback(async () => {
    if (active.current !== null) return;
    const hadFocus = !!controls.current?.contains(document.activeElement);
    const shouldRestoreFocus = () =>
      !!controls.current?.contains(document.activeElement) || (hadFocus && document.activeElement === document.body);
    const request = nextRequestId();
    active.current = request;
    setBusy(true);
    setError("");
    try {
      const result = await backend.installCli(id, command, request);
      if (active.current !== request) return;
      switch (result.status) {
        case "installed":
          await installed(shouldRestoreFocus());
          break;
        case "nodeRequired":
          setError(tx("Install Node.js with npm on the project host, then try again."));
          break;
        case "error":
          setError(tx`npm could not complete the operation (${result.code}).`);
          break;
      }
    } catch (e) {
      if (active.current === request && !isCancelled(e)) {
        setError(
          e instanceof IpcError && e.kind === "alreadyExists"
            ? tx("An installation for this agent is already running.")
            : e instanceof Error
              ? tx(e.message)
              : String(e),
        );
      }
    } finally {
      if (active.current === request) {
        restoreFocus.current = shouldRestoreFocus();
        active.current = null;
        setBusy(false);
      }
    }
  }, [id, command, backend, installed]);
  useEffect(
    () =>
      registerAction({
        id: "agents.installCli",
        title: "Install CLI",
        category: "Agents",
        enabled: () => active.current === null,
        run: install,
      }),
    [install],
  );
  useEffect(
    () => () => {
      if (active.current !== null) backend.cancel(active.current);
      active.current = null;
    },
    [backend, id, command],
  );
  useEffect(() => {
    if (!busy && restoreFocus.current) {
      restoreFocus.current = false;
      button.current?.focus();
    }
  }, [busy]);
  return (
    <>
      <p className={styles.text}>
        <code>{command}</code>
      </p>
      <div className={styles.actions} ref={controls}>
        <Button
          ref={button}
          size="small"
          variant="primary"
          disabled={busy}
          onClick={() => void executeAction("agents.installCli")}
        >
          {busy ? tx("Installing…") : tx("Install CLI")}
        </Button>
        {busy && (
          <Button size="small" onClick={() => active.current !== null && backend.cancel(active.current)}>
            <T>Cancel</T>
          </Button>
        )}
      </div>
      {busy && <ProgressBar value={null} aria-label={tx("Installing…")} />}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
    </>
  );
}

export function AgentCliUpdate({ agent, backend }: { agent: AgentProvider; backend: CommandsBackend }) {
  const active = useRef<RequestId | null>(null);
  const [busy, setBusy] = useState<"check" | "update" | null>(null);
  const [result, setResult] = useState<AgentCliUpdateResult | null>(null);
  const [error, setError] = useState("");
  useEffect(
    () => () => {
      if (active.current !== null) backend.cancel(active.current);
      active.current = null;
    },
    [backend],
  );
  const check = async (offer?: AgentCliOffer) => {
    const request = nextRequestId();
    active.current = request;
    setBusy(offer ? "update" : "check");
    setError("");
    setResult(null);
    try {
      const reply = offer
        ? await backend.updateCli(agent.id, offer, request)
        : await backend.checkCli(agent.id, request);
      if (active.current === request) setResult(reply);
    } catch (e) {
      if (active.current === request && !isCancelled(e)) {
        setError(
          e instanceof IpcError && e.kind === "alreadyExists"
            ? tx("An update for this agent is already running.")
            : e instanceof Error
              ? e.message
              : String(e),
        );
      }
    } finally {
      if (active.current === request) {
        active.current = null;
        setBusy(null);
      }
    }
  };
  return (
    <div className={styles.section}>
      <div className={styles.sectionTitle}>
        <T>CLI version</T>
        <span aria-hidden className={styles.sectionRule} />
      </div>
      <div className={styles.actions}>
        <Button size="small" disabled={!!busy} onClick={() => void check()}>
          {busy === "check" ? tx("Checking…") : tx("Check for updates")}
        </Button>
        {busy && (
          <Button size="small" onClick={() => backend.cancel(active.current!)}>
            <T>Cancel</T>
          </Button>
        )}
        {result?.status === "available" && (
          <Button size="small" variant="primary" onClick={() => void check(result)}>
            {tx`Update to ${result.latest}`}
          </Button>
        )}
      </div>
      <div aria-live="polite">
        {busy === "update" && (
          <p className={styles.text}>
            <T>Updating the npm installation…</T>
          </p>
        )}
        {result?.status === "available" && (
          <p
            className={styles.text}
          >{tx`Installed: ${result.current} · npm latest: ${result.latest} · ${result.prefix}`}</p>
        )}
        {result?.status === "permission" && (
          <p className={styles.text}>
            {tx`Installed: ${result.current} · npm latest: ${result.latest}. No write permission for the npm installation at ${result.prefix}.`}{" "}
            <Button
              size="small"
              onClick={() =>
                void openExternalUrl(
                  "https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally",
                )
              }
            >
              <T>View permission fixes</T>
            </Button>
          </p>
        )}
        {result?.status === "updated" && (
          <p className={styles.text}>{tx`Updated to ${result.current}. New sessions will use this version.`}</p>
        )}
        {result?.status === "current" && (
          <p className={styles.text}>{tx`Installed: ${result.current} · No newer npm release.`}</p>
        )}
        {result?.status === "channel" && (
          <p
            className={styles.text}
          >{tx`Installed: ${result.current}. Use your installer to manage this release channel.`}</p>
        )}
        {result?.status === "unmanaged" && (
          <p className={styles.text}>
            <T>This is not a global npm install OpenIDEA can update. Use its original installer.</T>
          </p>
        )}
        {(error || result?.status === "error") && (
          <p role="alert" className={styles.error}>
            {error || (result?.status === "error" && tx`npm could not complete the operation (${result.code}).`)}
          </p>
        )}
      </div>
    </div>
  );
}
