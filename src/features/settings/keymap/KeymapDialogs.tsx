/** Small modal dialogs of the Keymap page: keymap name (Duplicate / Rename), abbreviation and confirmations. */
import { useId, useState } from "react";
import { Dialog, Input, T } from "@/ui";
import type { Action } from "@/platform/actions";
import type { ActionAbbreviations } from "@/platform/actionAbbreviations";
import { actionHasAbbreviation, validateKeymapName, type CustomKeymaps } from "./model";
import styles from "./Keymap.module.css";

export function KeymapNameDialog({
  title,
  initial,
  customs,
  ownId,
  onCancel,
  onSubmit,
}: {
  title: string;
  initial: string;
  customs: CustomKeymaps;
  ownId?: string;
  onCancel: () => void;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState(initial);
  const id = useId();
  const error = validateKeymapName(name, customs, ownId);
  const submit = () => !error && onSubmit(name.trim());
  return (
    <Dialog
      open
      onClose={onCancel}
      title={title}
      width={380}
      buttons={[
        { label: "OK", role: "default", disabled: !!error, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.recordBody}>
        <div className={styles.recordRow}>
          <label className={styles.recordLabel} htmlFor={id}>
            <T>Name:</T>
          </label>
          <Input
            id={id}
            autoFocus
            value={name}
            invalid={!!error}
            onChange={(e) => setName(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
            }}
          />
        </div>
        {error && name.trim() !== "" && <div className={styles.nameError}>{error}</div>}
      </div>
    </Dialog>
  );
}

export function AbbreviationDialog({
  action,
  abbreviations,
  onCancel,
  onSubmit,
}: {
  action: Action;
  abbreviations: ActionAbbreviations;
  onCancel: () => void;
  onSubmit: (abbreviation: string) => void;
}) {
  const [abbreviation, setAbbreviation] = useState("");
  const id = useId();
  const code = abbreviation.trim();
  const duplicate = actionHasAbbreviation(abbreviations, action.id, code);
  const valid = !!code && !duplicate;
  const submit = () => valid && onSubmit(code);
  return (
    <Dialog
      open
      onClose={onCancel}
      title="Abbreviation"
      width={380}
      buttons={[
        { label: "OK", role: "default", disabled: !valid, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.recordBody}>
        <div className={styles.recordRow}>
          <label className={styles.recordLabel} htmlFor={id}>
            <T>Enter new abbreviation:</T>
          </label>
          <Input
            id={id}
            autoFocus
            value={abbreviation}
            invalid={duplicate}
            onChange={(e) => setAbbreviation(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
            }}
          />
        </div>
        {duplicate && (
          <div className={styles.nameError}>
            <T>The action already has this abbreviation</T>
          </div>
        )}
      </div>
    </Dialog>
  );
}
