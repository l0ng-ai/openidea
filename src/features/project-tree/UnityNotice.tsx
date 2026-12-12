import { useState } from "react";
import type { UnityProjectInfo } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { useI18n, useTx } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import styles from "./ProjectView.module.css";

const DISMISSED = "openidea.unityPackage.ignore:";

/** Above the Unity pane's tree: offers the OpenIDEA package, else says that Unity generated no C# projects. */
export function UnityNotice(props: { root: string; unity: UnityProjectInfo; onDone: () => void }) {
  const { root, unity, onDone } = props;
  const tx = useTx();
  const trusted = useProject((s) => !!s.project?.trusted);
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED + root) !== null);

  const outdated = unity.package === "outdated";
  if (!(outdated || unity.package === "missing") || !trusted || dismissed)
    return unity.projects.length ? null : (
      <div className={styles.unityNotice} role="status">
        {tx`C# project files are missing. In Unity, select an external script editor in Preferences > External Tools, then regenerate project files.`}
      </div>
    );

  const learnMore = () => {
    const language = useI18n.getState().locale.startsWith("zh") ? "zh" : "en";
    void openExternalUrl(`https://openidea.sh/${language}/languages/unity`).catch(() => {});
  };
  const dismiss = () => {
    localStorage.setItem(DISMISSED + root, "1");
    setDismissed(true);
    onDone();
  };
  return (
    <div className={styles.unityNotice} role="status">
      {outdated
        ? tx(
            "This project has an older version of the OpenIDEA package for Unity. The IDE needs a newer one to refresh, play, pause and step the Unity Editor.",
          )
        : tx(
            "This project does not have the OpenIDEA package for Unity. The package generates the C# project files and lets the IDE refresh, play, pause and step the Unity Editor.",
          )}
      <div className={styles.unityNoticeActions}>
        <button type="button" onClick={() => void executeAction("unity.addPackage").then(onDone)}>
          {outdated ? tx("Update Package") : tx("Add Package")}
        </button>
        <button type="button" onClick={learnMore}>
          {tx("Learn More")}
        </button>
        <button type="button" onClick={dismiss}>
          {tx("Don't Show Again")}
        </button>
      </div>
    </div>
  );
}
