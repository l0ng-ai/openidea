import { useEffect, useState } from "react";
import clsx from "clsx";
import { executeAction, useActions } from "@/platform/actions";
import { formatClock, formatDay } from "@/platform/dateFormat";
import { call, commands, onIdeEvent, type UpdateStatus } from "@/platform/ipc";
import { t, useTx } from "@/platform/i18n";
import {
  formatUpdateProgress,
  isActiveInstall,
  onUpdateInstall,
  snapshotToProgress,
  updateInstallEventsReady,
  type UpdateInstallSnapshot,
} from "@/platform/updateInstall";
import { Button, ProgressBar } from "@/ui";
import { Row, SearchLabel } from "../components/Form";
import { useLabelMatch } from "../components/context";
import formStyles from "../components/Form.module.css";
import styles from "./Updates.module.css";

export function UpdateVersionRow() {
  const tx = useTx();
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void commands
      .appBuildInfo()
      .then((info) => live && setVersion(info.version))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return (
    <Row label="Current version">
      <span>{version ?? tx("Loading…")}</span>
    </Row>
  );
}

export function UpdateCheckRow() {
  const tx = useTx();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [install, setInstall] = useState<UpdateInstallSnapshot | null>(null);
  const canCheck = useActions((s) => s.actions.has("app.checkForUpdates"));
  const checkedMatch = useLabelMatch("Last checked");
  const checkMatch = useLabelMatch("Check Now");
  const matched = checkedMatch || checkMatch;
  useEffect(() => {
    let live = true;
    let received = false;
    const offStatus = onIdeEvent("updateStatusChanged", ({ status }) => {
      received = true;
      if (live) setStatus(status);
    });
    const offInstall = onUpdateInstall((snapshot) => {
      if (live) setInstall(snapshot);
    });
    void updateInstallEventsReady()
      .then(() => call(commands.appUpdateStatus()))
      .then((status) => live && !received && setStatus(status))
      .catch(() => {});
    return () => {
      live = false;
      offStatus();
      offInstall();
    };
  }, []);
  const date = status?.lastChecked == null ? null : new Date(status.lastChecked);
  const lastChecked = !status ? tx("Loading…") : date ? `${formatDay(date)} ${formatClock(date)}` : tx("Never");
  const installing = isActiveInstall(install);
  const progress = install ? snapshotToProgress(install) : null;
  const formatted = progress ? formatUpdateProgress(progress) : null;
  const installTitle = install?.version
    ? t("app.update.downloading", { version: install.version })
    : t("app.update.installingMessage");
  return (
    <div className={styles.checkBlock}>
      <div className={clsx(styles.checkRow, matched && formStyles.matched)} data-search-match={matched || undefined}>
        <Button
          disabled={!canCheck || !status || status.checking || installing}
          onClick={() => void executeAction("app.checkForUpdates")}
        >
          <SearchLabel text={status?.checking ? "Checking for updates…" : "Check Now"} />
        </Button>
        <div className={styles.checkStatus} role="status">
          <SearchLabel text="Last checked" className={styles.checkedLabel} /> <span>{lastChecked}</span>
        </div>
      </div>
      {install && formatted && (
        <div className={styles.installStatus} role="status">
          <div className={styles.installHeader}>
            <span className={styles.installTitle}>{installTitle}</span>
            <span className={styles.installMessage}>{formatted.message}</span>
            {install.phase === "downloading" && (
              <Button onClick={() => void commands.cancelRequest(install.requestId).catch(() => {})}>
                {t("app.update.cancel")}
              </Button>
            )}
          </div>
          <ProgressBar value={formatted.fraction} aria-label={installTitle} />
        </div>
      )}
      {install?.phase === "installed" && (
        <div className={styles.installStatus} role="status">
          <div className={styles.installHeader}>
            <span className={styles.installTitle}>{t("app.update.installed", { version: install.version ?? "" })}</span>
            <span className={styles.installMessage}>{t("app.update.installedBody")}</span>
            <Button onClick={() => void commands.appRestart()}>{t("app.update.restart")}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
