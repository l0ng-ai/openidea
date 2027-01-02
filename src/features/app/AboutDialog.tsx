import { writeClipboardText } from "@/platform/clipboard";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { revealInFileManager } from "@/platform/fileManager";
import { t as translate, tEnglish, useT, type Translate } from "@/platform/i18n";
import { commands, isTauri, type AppInfo, type BuildInfo } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import clsx from "clsx";
import { Dialog, IconButton, lazyComponent, selectableText } from "@/ui";
import { releaseArtSeed } from "@/ui/releaseArtSeed";
import { useAppIcon } from "@/platform/appIcon";
import { buildInfo, currentBuildInfo, guessOs } from "./host";
import styles from "./app.module.css";

const ReleaseArt = lazyComponent(() => import("@/ui/ReleaseArtView").then((m) => m.ReleaseArt));

export const useAbout = create<{ open: boolean }>(() => ({ open: false }));

export const showAbout = () => useAbout.setState({ open: true });

function osName(os: string, t: Translate): string {
  const key = `os.${os}`;
  const v = t(key);
  return v === key ? os : v;
}

export function aboutRows(b: BuildInfo | null, configDir: string | null, t = translate): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  if (b) {
    rows.push([t("app.about.version"), b.version]);
    rows.push([t("app.about.build"), `${b.build} (${b.profile})`]);
    rows.push([t("app.about.platform"), `${osName(b.os, t)} ${b.arch}`]);
    rows.push([t("app.about.runtime"), `Tauri ${b.tauri}`]);
  } else {
    rows.push([t("app.about.platform"), osName(guessOs(), t)]);
  }
  if (configDir) rows.push([t("app.about.configDir"), configDir]);
  return rows;
}

function aboutInfoText(build: BuildInfo | null, configDir: string | null): string {
  const rows = aboutRows(build, configDir, tEnglish);
  return [tEnglish("app.about.title"), ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
}

export function AboutOverlay() {
  const open = useAbout((s) => s.open);
  if (!open) return null;
  return <AboutDialog onClose={() => useAbout.setState({ open: false })} />;
}

function AboutDialog({ onClose }: { onClose: () => void }) {
  const logo = useAppIcon();
  const t = useT();
  const [build, setBuild] = useState<BuildInfo | null>(() => currentBuildInfo());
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
  const configDir = app?.configDir ?? null;
  const rows = aboutRows(build, configDir, t);
  const copy = () => {
    void writeClipboardText(aboutInfoText(build, configDir)).then(() => setCopied(true));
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
      <div className={styles.aboutHero}>
        <ReleaseArt seed={releaseArtSeed(build)} className={styles.aboutArt} />
        <div className={styles.heroContent}>
          <img className={styles.heroLogo} src={logo} alt="" width={48} height={48} draggable={false} />
          <div className={styles.heroText}>
            <div className={styles.heroTitle}>OpenIDEA</div>
            {build && (
              <div className={styles.heroSubtitle}>
                {t("app.about.version")} {build.version}
              </div>
            )}
          </div>
        </div>
      </div>
      <div className={styles.about}>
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
