/** The abbreviation prompt of Update Tag with Emmet and Surround with Emmet. */
import { useState } from "react";
import { Dialog, Input } from "@/ui";
import styles from "./Emmet.module.css";
import { Pending, usePrompt } from "./abbreviationPrompt";

function PromptDialog({ title, label, example, valid, resolve }: Pending) {
  const [value, setValue] = useState("");
  const empty = !value.trim();
  const invalid = !empty && !!valid && !valid(value);
  const done = (v: string | null) => {
    usePrompt.setState({ pending: null });
    resolve(v);
  };
  return (
    <Dialog
      open
      title={title}
      onClose={() => done(null)}
      width={420}
      buttons={[
        { label: "OK", role: "default", disabled: empty || invalid, onClick: () => done(value) },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.body}>
        <label className={styles.label} htmlFor="emmet-abbreviation">
          {label} <code>{example}</code>
        </label>
        <Input
          id="emmet-abbreviation"
          autoFocus
          spellCheck={false}
          invalid={invalid}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </div>
    </Dialog>
  );
}

export function AbbreviationDialogHost() {
  const pending = usePrompt((s) => s.pending);
  return pending ? <PromptDialog {...pending} /> : null;
}
