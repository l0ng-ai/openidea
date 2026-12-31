import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { writeClipboardText } from "@/platform/clipboard";
import { tx, useTx } from "@/platform/i18n";
import { commands, isTauri, type BuildInfo } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { guessOs } from "@/platform/platformInfo";
import { Button, Dialog, IconButton, selectableText, T } from "@/ui";
import { buildGitHubIssueUrl, buildIssueBody, buildIssueTitle } from "./reportIssue";
import { closePluginIssueReport, usePluginIssueReport, type PluginIssueDraft } from "./reportIssueStore";
import styles from "./ReportPluginIssueDialog.module.css";

let cachedBuildInfo: Promise<BuildInfo | null> | null = null;

function loadBuildInfo(): Promise<BuildInfo | null> {
  cachedBuildInfo ??= isTauri()
    ? commands.appBuildInfo().catch(() => {
        cachedBuildInfo = null;
        return null;
      })
    : Promise.resolve(null);
  return cachedBuildInfo;
}

export function ReportPluginIssueDialogHost() {
  const draft = usePluginIssueReport((s) => s.draft);
  if (!draft) return null;
  return <ReportPluginIssueDialog draft={draft} onClose={closePluginIssueReport} />;
}

function ReportPluginIssueDialog({ draft, onClose }: { draft: PluginIssueDraft; onClose: () => void }) {
  const t = useTx();
  const [build, setBuild] = useState<BuildInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [edited, setEdited] = useState(false);

  const osFallback = guessOs();
  const defaultBody = useMemo(
    () =>
      buildIssueBody({
        pluginId: draft.pluginId,
        failure: draft.failure,
        build,
        osFallback,
      }),
    [build, draft.failure, draft.pluginId, osFallback],
  );
  const [body, setBody] = useState(defaultBody);

  useEffect(() => {
    let live = true;
    void loadBuildInfo().then((info) => {
      if (live) setBuild(info);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (!edited) setBody(defaultBody);
  }, [defaultBody, edited]);

  const title = useMemo(() => buildIssueTitle(draft.pluginId, draft.failure), [draft.failure, draft.pluginId]);
  const resolved = useMemo(() => {
    if (draft.target.kind === "github") {
      return buildGitHubIssueUrl(draft.target.baseUrl, title, body);
    }
    return { url: draft.target.url, urlTruncated: false };
  }, [body, draft.target, title]);

  const handleCopy = () => {
    void writeClipboardText(body).then(() => setCopied(true));
  };

  const handleOpen = () => {
    void openExternalUrl(resolved.url).catch(() => {});
    onClose();
  };

  const primaryLabel = draft.target.kind === "github" ? t("Open on GitHub…") : t("Open Homepage…");

  return (
    <Dialog
      open
      onClose={onClose}
      title={t`Report Issue for ${draft.pluginName}`}
      width={560}
      footerStart={
        <IconButton
          icon={copied ? "check" : "copy"}
          title={copied ? t("Copied") : t("Copy diagnostic report")}
          aria-label={copied ? t("Copied") : t("Copy diagnostic report")}
          onClick={handleCopy}
        />
      }
      buttons={[
        { label: t("Cancel"), onClick: onClose },
        { label: primaryLabel, role: "default", onClick: handleOpen, autoFocus: true },
      ]}
    >
      <div className={styles.content}>
        <p className={styles.intro}>
          {draft.target.kind === "github" ? (
            <T>
              Nothing is sent automatically. Continuing opens a pre-filled GitHub issue form in your browser so you can
              review and submit it yourself.
            </T>
          ) : (
            <T>
              Nothing is sent automatically. Copy the diagnostics below and open the plugin&apos;s page in your browser
              to report the issue.
            </T>
          )}
        </p>

        <div className={styles.targetRow}>
          <span>
            <T>Destination:</T>
          </span>
          <span className={clsx(styles.targetUrl, selectableText)}>{draft.target.displayUrl}</span>
        </div>

        <div className={styles.editorHeader}>
          <label className={styles.label} htmlFor="plugin-issue-report-body">
            <T>Diagnostic summary (local paths and common tokens redacted; editable before sending)</T>
          </label>
          {edited && (
            <Button
              size="small"
              variant="ghost"
              onClick={() => {
                setEdited(false);
                setBody(defaultBody);
              }}
            >
              <T>Reset</T>
            </Button>
          )}
        </div>

        <textarea
          id="plugin-issue-report-body"
          className={styles.textarea}
          value={body}
          onChange={(e) => {
            setEdited(true);
            setCopied(false);
            setBody(e.target.value);
          }}
          rows={12}
          spellCheck={false}
        />

        {resolved.urlTruncated && (
          <p className={styles.note}>
            {tx(
              "The browser URL length limit was reached, so the pre-filled form will be truncated. Use Copy to paste the full diagnostics.",
            )}
          </p>
        )}
      </div>
    </Dialog>
  );
}
