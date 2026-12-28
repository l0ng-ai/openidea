import { useState, useSyncExternalStore } from "react";
import { create } from "zustand";
import { writeClipboardText } from "@/platform/clipboard";
import { useTx } from "@/platform/i18n";
import { Button, Dialog } from "@/ui";
import { ProjectAvatar } from "./ProjectBadge";
import { setProjectIconSuppressed, useProjectIconInfo } from "./projectIcon";
import { subscribeTabColors, tabColorOverride, tabColorVars, tabColorsVersion } from "./tabColors";
import styles from "./ProjectIconDialog.module.css";

export interface ProjectIconTarget {
  root: string;
  name: string;
}

export const useProjectIconDialog = create<{ target: ProjectIconTarget | null }>(() => ({ target: null }));

/** View Project Icon…: the icon's source and URL, and the choice between icon and coloured initials. */
export function openProjectIconDialog(root: string, name: string): void {
  useProjectIconDialog.setState({ target: { root, name } });
}

/** A data URL is too long to show whole; its MIME type and size identify it. */
function urlSummary(url: string): string {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(url);
  if (!match) return url;
  const bytes = Math.floor((match[2]!.length * 3) / 4);
  const size =
    bytes < 1024
      ? `${bytes} B`
      : bytes < 1024 * 1024
        ? `${(bytes / 1024).toFixed(1)} KB`
        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `data:${match[1]};base64,… (${size})`;
}

export function ProjectIconDialog() {
  const target = useProjectIconDialog((s) => s.target);
  if (!target) return null;
  return <Panel key={target.root} target={target} />;
}

function Panel({ target }: { target: ProjectIconTarget }) {
  const tx = useTx();
  const info = useProjectIconInfo(target.root);
  const [copied, setCopied] = useState(false);
  useSyncExternalStore(subscribeTabColors, tabColorsVersion);
  const close = () => useProjectIconDialog.setState({ target: null });
  const hasIcon = info.kind !== "none";
  const toggle = () => {
    setProjectIconSuppressed(target.root, !info.suppressed);
  };
  const copy = () => {
    if (!info.url) return;
    void writeClipboardText(info.url)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };
  const origin =
    info.origin === "custom"
      ? "Custom icon"
      : info.origin === "github"
        ? "GitHub avatar"
        : info.origin === "file"
          ? "Auto-detected"
          : "No icon";

  return (
    <Dialog
      open
      blockWorkbenchShortcuts
      onClose={close}
      title="Project Icon"
      width={480}
      buttons={[
        ...(hasIcon
          ? [
              {
                label: info.suppressed ? "Show Project Icon" : "Use Coloured Initials",
                role: "extra" as const,
                onClick: toggle,
              },
            ]
          : []),
        { label: "Close", role: "cancel" as const, onClick: close },
      ]}
    >
      <div className={styles.body}>
        <div className={styles.hero}>
          <span className={styles.preview} style={tabColorVars(target.name, tabColorOverride(target.root))}>
            <ProjectAvatar name={target.name} root={target.root} />
          </span>
          <div className={styles.identity}>
            <span className={styles.name}>{target.name}</span>
            <span className={styles.origin}>
              <span>{tx(origin)}</span>
              {info.source && (
                <>
                  <span className={styles.separator}>·</span>
                  <span className={styles.source}>{info.source}</span>
                </>
              )}
            </span>
          </div>
        </div>
        {info.url && (
          <div className={styles.field}>
            <div className={styles.fieldHeader}>
              <span className={styles.fieldLabel}>{tx("URL")}</span>
              <Button variant="ghost" size="small" onClick={copy}>
                {copied ? "Copied" : "Copy URL"}
              </Button>
            </div>
            <code className={styles.url} title={info.url}>
              {urlSummary(info.url)}
            </code>
          </div>
        )}
        {info.suppressed && hasIcon && (
          <div className={styles.note}>{tx("Icon hidden, showing coloured initials")}</div>
        )}
      </div>
    </Dialog>
  );
}
