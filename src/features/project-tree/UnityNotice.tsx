import { useEffect, useState } from "react";
import type { UnityProjectInfo } from "@/bindings";
import { executeAction, registerActions } from "@/platform/actions";
import { useI18n, useTx } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import styles from "./ProjectView.module.css";

const DISMISSED = "openidea.unityPackage.ignore:";

/** Above the Unity pane's tree: offers the OpenIDEA package, else says that Unity generated no C# projects. */
export function UnityNotice(props: { location: string; unity: UnityProjectInfo; onDone: () => void }) {
  const { location, unity, onDone } = props;
  const tx = useTx();
  const trusted = useProject((s) => !!s.project?.trusted);
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED + location) !== null);

  const outdated = unity.package === "outdated";
  const offer = (outdated || unity.package === "missing") && trusted && !dismissed;
  useEffect(() => {
    if (!offer) return;
    return registerActions([
      {
        id: "unity.learnMore",
        category: "Unity",
        title: "Learn More",
        run: () => {
          const language = useI18n.getState().locale.startsWith("zh") ? "zh" : "en";
          return openExternalUrl(`https://openidea.sh/${language}/languages/unity`).catch(() => {});
        },
      },
      {
        id: "unity.dismissPackageNotice",
        category: "Unity",
        title: "Don't Show Again",
        run: () => {
          localStorage.setItem(DISMISSED + location, "1");
          setDismissed(true);
          onDone();
        },
      },
    ]);
  }, [location, offer, onDone]);
  if (!offer)
    return unity.projects.length ? null : (
      <div className={styles.unityNotice} role="status">
        {tx`C# project files are missing. In Unity, select an external script editor in Preferences > External Tools, then regenerate project files.`}
      </div>
    );

  return (
    <div className={styles.unityNotice} role="status">
      {outdated
        ? tx(
            "This project has an older version of the OpenIDEA package for Unity. Update it to get the latest fixes. Refreshing, playing, pausing and stepping the Unity Editor need 1.1.0 or later.",
          )
        : tx(
            "This project does not have the OpenIDEA package for Unity. The package generates the C# project files and lets the IDE refresh, play, pause and step the Unity Editor.",
          )}
      <div className={styles.unityNoticeActions}>
        <button type="button" onClick={() => void executeAction("unity.addPackage").then(onDone)}>
          {outdated ? tx("Update Package") : tx("Add Package")}
        </button>
        <button type="button" onClick={() => void executeAction("unity.learnMore")}>
          {tx("Learn More")}
        </button>
        <button type="button" onClick={() => void executeAction("unity.dismissPackageNotice")}>
          {tx("Don't Show Again")}
        </button>
      </div>
    </div>
  );
}
