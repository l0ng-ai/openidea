/** The abbreviation prompt of Update Tag with Emmet and Surround with Emmet. */
import { useState } from "react";
import { create } from "zustand";
import { Dialog, Input } from "@/ui";
import styles from "./Emmet.module.css";

interface Prompt {
  title: string;
  label: string;
  example: string;
  /** Marks the field and disables OK while the abbreviation cannot be applied. */
  valid?: (abbreviation: string) => boolean;
}

interface Pending extends Prompt {
  resolve: (abbreviation: string | null) => void;
}

const usePrompt = create<{ pending: Pending | null }>(() => ({ pending: null }));

/** Asks for an abbreviation; null when cancelled. */
export function promptAbbreviation(prompt: Prompt): Promise<string | null> {
  usePrompt.getState().pending?.resolve(null);
  return new Promise((resolve) => usePrompt.setState({ pending: { ...prompt, resolve } }));
}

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
