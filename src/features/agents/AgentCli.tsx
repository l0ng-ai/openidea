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

export function AgentCliUpdate({
  agent,
  backend,
  managed = false,
  onChanged,
}: {
  agent: AgentProvider;
  backend: CommandsBackend;
  managed?: boolean;
  onChanged?: () => Promise<void> | void;
}) {
  const active = useRef<RequestId | null>(null);
  const keepResult = useRef(false);
  const prevProgram = useRef(agent.program);
  const [busy, setBusy] = useState<"check" | "update" | "remove" | null>(null);
  const [result, setResult] = useState<AgentCliUpdateResult | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (prevProgram.current === agent.program) return;
    prevProgram.current = agent.program;
    if (keepResult.current) {
      keepResult.current = false;
      return;
    }
    setResult(null);
    setError("");
  }, [agent.program]);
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
      if (active.current === request) {
        if (reply.status === "updated") {
          keepResult.current = true;
          setResult(reply);
          await onChanged?.();
        } else {
          setResult(reply);
        }
      }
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
  const removeManaged = async () => {
    if (!backend.removeManagedCli || busy) return;
    setBusy("remove");
    setError("");
    setResult(null);
    try {
      await backend.removeManagedCli(agent.id);
      await onChanged?.();
    } catch (e) {
      setError(
        e instanceof IpcError && e.kind === "alreadyExists"
          ? tx("An update for this agent is already running.")
          : e instanceof Error
            ? e.message
            : String(e),
      );
    } finally {
      setBusy(null);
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
        {busy && busy !== "remove" && (
          <Button size="small" onClick={() => backend.cancel(active.current!)}>
            <T>Cancel</T>
          </Button>
        )}
        {result?.status === "available" && (
          <Button size="small" variant="primary" onClick={() => void check(result)}>
            {tx`Update to ${result.latest}`}
          </Button>
        )}
        {result?.status === "installManaged" && (
          <Button size="small" variant="primary" onClick={() => void check(result)}>
            {tx`Install ${result.latest} in OpenIDEA`}
          </Button>
        )}
        {result?.status === "permission" && result.managedOffer && (
          <Button size="small" variant="primary" onClick={() => void check(result.managedOffer!)}>
            {tx`Install ${result.managedOffer.latest} in OpenIDEA`}
          </Button>
        )}
        {managed && backend.removeManagedCli && (
          <Button size="small" disabled={!!busy} onClick={() => void removeManaged()}>
            {busy === "remove" ? tx("Removing…") : tx("Remove OpenIDEA copy")}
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
        {result?.status === "installManaged" && (
          <p
            className={styles.text}
          >{tx`Installed: ${result.current} · npm latest: ${result.latest}. OpenIDEA can install and manage ${result.latest} at ${result.prefix}.`}</p>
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
            {result.current && result.latest
              ? tx`Installed: ${result.current} · npm latest: ${result.latest}. This is not a global npm install OpenIDEA can update. Use its original installer.`
              : result.current
                ? tx`Installed: ${result.current}. This is not a global npm install OpenIDEA can update. Use its original installer.`
                : tx("This is not a global npm install OpenIDEA can update. Use its original installer.")}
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
