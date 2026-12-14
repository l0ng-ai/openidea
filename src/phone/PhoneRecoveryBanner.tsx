import { executeAction } from "@/platform/actions";
import { Button, T } from "@/ui";
import { Spinner } from "@/ui/Spinner";
import { usePhoneRecovery } from "./session";
import styles from "./PhoneGate.module.css";

export function PhoneRecoveryBanner() {
  const phase = usePhoneRecovery((s) => s.current?.phase);
  if (!phase || phase === "silent") return null;
  return (
    <div className={styles.recovery}>
      <span role="status">
        {phase === "failed" ? (
          <T>Server disconnected</T>
        ) : (
          <>
            <Spinner size={12} />
            <T>Reconnecting…</T>
          </>
        )}
      </span>
      {phase === "failed" && (
        <Button size="small" onClick={() => void executeAction("phone.reconnect")}>
          <T>Retry</T>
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
