import { useEffect, useState } from "react";
import clsx from "clsx";
import { executeAction, useActions } from "@/platform/actions";
import { formatClock, formatDay } from "@/platform/dateFormat";
import { call, commands, onIdeEvent, type UpdateStatus } from "@/platform/ipc";
import { t, useTx } from "@/platform/i18n";
import { progressText } from "@/features/app/updates";
import { Button } from "@/ui";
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
  const canCheck = useActions((s) => s.actions.has("app.checkForUpdates"));
  const checkedMatch = useLabelMatch("Last checked");
  const checkMatch = useLabelMatch("Check Now");
  const matched = checkedMatch || checkMatch;
  useEffect(() => {
    let live = true;
    let received = false;
    const off = onIdeEvent("updateStatusChanged", ({ status }) => {
      received = true;
      if (live) setStatus(status);
    });
    void call(commands.appUpdateStatus())
      .then((status) => live && !received && setStatus(status))
      .catch(() => {});
    return () => {
      live = false;
      off();
    };
  }, []);
  const date = status?.lastChecked == null ? null : new Date(status.lastChecked);
  const lastChecked = !status ? tx("Loading…") : date ? `${formatDay(date)} ${formatClock(date)}` : tx("Never");
  const install = status?.install ?? null;
  const phase = install?.phase ?? null;
  const installing = phase?.phase === "downloading" || phase?.phase === "installing";
  const installLabel = !install
    ? null
    : phase?.phase === "downloading"
      ? `${t("app.update.downloading", { version: install.version })} — ${
          progressText({ type: "downloading", downloaded: phase.downloaded, total: phase.total }).message
        }`
      : phase?.phase === "installing"
        ? `${t("app.update.downloading", { version: install.version })} — ${t("app.update.installingMessage")}`
        : phase?.phase === "installed"
          ? t("app.update.installed", { version: install.version })
          : phase?.phase === "failed"
            ? `${t("app.update.installFailed")}: ${phase.message}`
            : null;
  return (
    <>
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
      {install && installLabel && (
        <div className={styles.checkRow} role="status">
          <div className={styles.checkStatus}>{installLabel}</div>
          {phase?.phase === "downloading" && (
            <Button onClick={() => void commands.cancelRequest(install.requestId).catch(() => {})}>
              {t("app.update.cancel")}
            </Button>
          )}
          {phase?.phase === "installed" && (
            <Button onClick={() => void commands.appRestart()}>{t("app.update.restart")}</Button>
          )}
        </div>
      )}
    </>
  );
}
