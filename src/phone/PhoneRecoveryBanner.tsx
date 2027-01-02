import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { Button, Icon, T } from "@/ui";
import { Spinner } from "@/ui/Spinner";
import { usePhoneRecovery } from "./session";
import styles from "./PhoneGate.module.css";

export function PhoneRecoveryBanner() {
  const phase = usePhoneRecovery((s) => s.current?.phase);
  if (!phase || phase === "silent") return null;
  const tone =
    phase === "failed" || phase === "stopped"
      ? styles.recoveryError
      : phase === "slow" || phase === "offline"
        ? styles.recoveryWarn
        : undefined;
  return (
    <div className={clsx(styles.recovery, tone)}>
      <span role="status">
        {phase === "stopped" ? (
          <>
            <Icon name="warning" size={14} />
            <T>Server stopped</T>
          </>
        ) : phase === "failed" ? (
          <>
            <Icon name="warning" size={14} />
            <T>Server disconnected</T>
          </>
        ) : phase === "offline" ? (
          <>
            <Icon name="warning" size={14} />
            <T>Offline — waiting for network…</T>
          </>
        ) : phase === "slow" ? (
          <>
            <Spinner size={12} />
            <T>Connection is slow — reconnecting…</T>
          </>
        ) : (
          <>
            <Spinner size={12} />
            <T>Reconnecting…</T>
          </>
        )}
      </span>
      {(phase === "slow" || phase === "failed" || phase === "stopped") && (
        <Button size="small" onClick={() => void executeAction("phone.reconnect")}>
          {phase === "stopped" ? <T>Start Server and Connect</T> : <T>Retry</T>}
        </Button>
      )}
      {phase !== "connecting" && (
        <Button size="small" variant="ghost" onClick={() => void executeAction("phone.projectsAndConnections")}>
          <T>Switch Project…</T>
        </Button>
      )}
    </div>
  );
}
