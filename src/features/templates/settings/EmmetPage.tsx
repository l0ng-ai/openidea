/** Settings › Editor › Emmet. */
import { useId } from "react";
import { Checkbox, Radio, T } from "@/ui";
import { useTx } from "@/platform/i18n";
import { updateEmmetSettings, useEmmetSettings, type EmmetExpandKey } from "../emmet/store";
import styles from "./Settings.module.css";

const EXPAND_KEYS: readonly EmmetExpandKey[] = ["Tab", "Enter"];

function EmmetPreview() {
  const t = useTx();
  return (
    <section className={styles.emmetPreview} aria-label={t("Emmet preview")}>
      <div className={styles.emmetExamples}>
        <div className={styles.emmetExample}>
          <code>{"ul>li.item*2"}</code>
          <pre>
            <code>{'<ul>\n  <li class="item"></li>\n  <li class="item"></li>\n</ul>'}</code>
          </pre>
        </div>
        <div className={styles.emmetExample}>
          <code>m10</code>
          <pre>
            <code>margin: 10px;</code>
          </pre>
        </div>
      </div>
    </section>
  );
}

export function EmmetPage() {
  const settings = useEmmetSettings();
  const t = useTx();
  const keyName = useId();
  return (
    <div className={styles.page}>
      <div className={styles.emmetOptions}>
        <Checkbox
          checked={settings.enabled}
          onChange={(enabled) => updateEmmetSettings({ enabled })}
          label="Enable Emmet"
        />
        <div className={styles.emmetDependentOptions}>
          <div className={styles.emmetRadioGroup} role="radiogroup" aria-label={t("Expand abbreviation with")}>
            <span className={styles.emmetRadioLabel}>
              <T>Expand abbreviation with</T>
            </span>
            {EXPAND_KEYS.map((key) => (
              <Radio
                key={key}
                name={keyName}
                checked={settings.expandKey === key}
                disabled={!settings.enabled}
                onChange={() => updateEmmetSettings({ expandKey: key })}
                label={<code>{key}</code>}
              />
            ))}
          </div>
          <Checkbox
            checked={settings.expandUnknown}
            disabled={!settings.enabled}
            onChange={(expandUnknown) => updateEmmetSettings({ expandUnknown })}
            label="Enable Emmet for unknown CSS properties"
          />
          <div className={styles.hint}>
            <T>Let CSS properties Emmet does not know expand as written instead of being ignored.</T>
          </div>
        </div>
      </div>
      {settings.enabled && (
        <div className={styles.hint}>
          {t`Type an Emmet abbreviation in a markup or stylesheet file and press ${settings.expandKey} to expand it.`}
        </div>
      )}
      <EmmetPreview />
    </div>
  );
}
