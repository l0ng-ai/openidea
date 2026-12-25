import { writeClipboardText } from "@/platform/clipboard";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { revealInFileManager } from "@/platform/fileManager";
import { lookup, t as translate, useT, type Translate } from "@/platform/i18n";
import { commands, isTauri, type AppInfo, type BuildInfo } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import clsx from "clsx";
import { Dialog, IconButton, selectableText } from "@/ui";
import { useAppIcon } from "@/platform/appIcon";
import { buildInfo, guessOs } from "./host";
import styles from "./app.module.css";

export const useAbout = create<{ open: boolean }>(() => ({ open: false }));

export const showAbout = () => useAbout.setState({ open: true });

function osName(os: string, tr: Translate = translate): string {
  const key = `os.${os}`;
  const v = tr(key);
  return v === key ? os : v;
}

export function aboutRows(
  b: BuildInfo | null,
  configDir: string | null,
  tr: Translate = translate,
): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  if (b) {
    rows.push([tr("app.about.version"), b.version]);
    rows.push([tr("app.about.build"), `${b.build} (${b.profile})`]);
    rows.push([tr("app.about.platform"), `${osName(b.os, tr)} ${b.arch}`]);
    rows.push([tr("app.about.runtime"), `Tauri ${b.tauri}`]);
  } else {
    rows.push([tr("app.about.platform"), osName(guessOs(), tr)]);
  }
  if (configDir) rows.push([tr("app.about.configDir"), configDir]);
  return rows;
}

/** English strings for bug reports: bug report templates are filled in English (issue #13867). */
function englishT(): Translate {
  return (key) => lookup(key, { messages: {} }) ?? key;
}

export function AboutOverlay() {
  const open = useAbout((s) => s.open);
  if (!open) return null;
  return <AboutDialog onClose={() => useAbout.setState({ open: false })} />;
}

function AboutDialog({ onClose }: { onClose: () => void }) {
  const logo = useAppIcon();
  const t = useT();
  const [build, setBuild] = useState<BuildInfo | null>(null);
  const [app, setApp] = useState<AppInfo | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let live = true;
    void buildInfo().then((b) => live && setBuild(b));
    if (isTauri())
      void commands
        .appInfo()
        .then((a) => live && setApp(a))
        .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const rows = aboutRows(build, app?.configDir ?? null);
  const copy = () => {
    const en = englishT();
    const text = [
      en("app.about.title"),
      ...aboutRows(build, app?.configDir ?? null, en).map(([k, v]) => `${k}: ${v}`),
    ].join("\n");
    void writeClipboardText(text).then(() => setCopied(true));
  };
  const run = (id: string) => {
    onClose();
    void executeAction(id);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      aria-label={t("app.about.title")}
      width={520}
      footerStart={
        <IconButton
          icon={copied ? "check" : "copy"}
          title={copied ? t("common.copied") : t("app.about.copyInfo")}
          onClick={copy}
        />
      }
      buttons={[{ label: t("common.close"), role: "default", onClick: onClose, autoFocus: true }]}
    >
      <div className={styles.about}>
        <img className={styles.logo} src={logo} alt="" width={64} height={64} />
        <div className={styles.aboutBody}>
          <div className={clsx(styles.productName, selectableText)}>OpenIDEA {build?.version ?? ""}</div>
          {build && (
            <div className={clsx(styles.aboutLine, selectableText)}>
              {t("app.about.build")} #{build.build} ({build.profile})
            </div>
          )}
          <div className={clsx(styles.tagline, selectableText)}>{t("app.about.tagline")}</div>
          <dl className={styles.facts}>
            {rows
              .filter(([k]) => k !== t("app.about.version") && k !== t("app.about.build"))
              .map(([k, v]) => (
                <div key={k} className={styles.fact}>
                  <dt>{k}:</dt>
                  <dd title={v}>{v}</dd>
                </div>
              ))}
          </dl>
          <div className={styles.links}>
            <button type="button" className={styles.link} onClick={() => run("help.keymapReference")}>
              {t("app.action.keymapReference")}
            </button>
            <button type="button" className={styles.link} onClick={() => run("help.showLog")}>
              {t("app.action.showLog", { os: build?.os ?? guessOs() })}
            </button>
            {app && (
              <button
                type="button"
                className={styles.link}
                onClick={() => void revealInFileManager(app.configDir, null)}
              >
                {t("app.about.showConfig")}
              </button>
            )}
            <button
              type="button"
              className={styles.link}
              onClick={() =>
                void openExternalUrl("https://github.com/l0ng-ai/openidea/issues/new/choose").catch(() => {})
              }
            >
              {t("app.about.reportIssue")}
            </button>
          </div>
          <div className={clsx(styles.license, selectableText)}>
            {t("app.about.copyright")}
            <br />
            {t("app.about.license")}
          </div>
          <div className={clsx(styles.disclaimer, selectableText)}>
            {t("app.about.thirdParty")} {t("app.about.disclaimer")}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
