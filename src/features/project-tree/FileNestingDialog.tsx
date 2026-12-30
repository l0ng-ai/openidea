/**
 * "File Nesting…" (Project view › Appearance): the on/off switch and the
 * parent / child suffix rules, as in IDEA's File Nesting dialog.
 */
import { useState } from "react";
import { Button, Checkbox, Dialog, IconButton, Input, T } from "@/ui";
import { tx } from "@/platform/i18n";
import { create } from "zustand";
import { setFileNestingConfig, useFileNesting, type FileNestingRule } from "./fileNesting";
import styles from "./FileNestingDialog.module.css";

const useFileNestingDialog = create<{ open: boolean }>(() => ({ open: false }));
let dialogSeq = 0;

export function openFileNestingDialog() {
  dialogSeq++;
  useFileNestingDialog.setState({ open: true });
}

export function closeFileNestingDialog() {
  useFileNestingDialog.setState({ open: false });
}

export function useFileNestingDialogOpen(): boolean {
  return useFileNestingDialog((s) => s.open);
}

/** Test hook: whether the File Nesting dialog is currently open. */
export function fileNestingDialogOpen(): boolean {
  return useFileNestingDialog.getState().open;
}

interface DraftRule extends FileNestingRule {
  id: number;
}

/** One row per run of rules with the same parent, its child suffixes separated by semicolons, as IDEA lists them. */
function rowsOf(rules: readonly FileNestingRule[]): FileNestingRule[] {
  const rows: FileNestingRule[] = [];
  for (const { parent, child } of rules) {
    const last = rows.at(-1);
    if (last?.parent === parent) last.child += `; ${child}`;
    else rows.push({ parent, child });
  }
  return rows;
}

const rulesOf = ({ parent, child }: FileNestingRule): FileNestingRule[] =>
  child.split(";").map((suffix) => ({ parent, child: suffix.trim() }));

let draftSeq = 0;
const draft = (rule: FileNestingRule): DraftRule => ({ ...rule, id: ++draftSeq });

function FileNestingDialog() {
  const config = useFileNesting((s) => s.config);
  const [enabled, setEnabled] = useState(config.enabled);
  const [rules, setRules] = useState<readonly DraftRule[]>(() =>
    config.rules.length ? rowsOf(config.rules).map(draft) : [draft({ parent: "", child: "" })],
  );

  const usable = rules.flatMap(rulesOf).filter((r) => r.parent && r.child && r.parent !== r.child);
  const changed = enabled !== config.enabled || JSON.stringify(usable) !== JSON.stringify(config.rules);

  const update = (id: number, key: keyof FileNestingRule, value: string) =>
    setRules((current) => current.map((rule) => (rule.id === id ? { ...rule, [key]: value } : rule)));

  const remove = (id: number) =>
    setRules((current) =>
      current.length <= 1 ? [draft({ parent: "", child: "" })] : current.filter((rule) => rule.id !== id),
    );

  const submit = () => {
    if (changed) setFileNestingConfig({ enabled, rules: usable });
    closeFileNestingDialog();
  };

  return (
    <Dialog
      open
      title="File Nesting"
      onClose={closeFileNestingDialog}
      width={520}
      buttons={[
        { label: "OK", role: "default", onClick: submit },
        { label: "Cancel", role: "cancel", onClick: closeFileNestingDialog },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Checkbox
          checked={enabled}
          onChange={setEnabled}
          label="Enable File Nesting"
          aria-label="Enable File Nesting"
        />
        <p className={styles.hint}>
          <T>Within a directory, a file nests under a parent when stripping the suffixes leaves the same name.</T>
        </p>
        <p className={styles.hint}>
          <T>In the child suffix, * matches any characters, e.g. .*.tsx.</T>{" "}
          <T>Separate several child suffixes with semicolons.</T>
        </p>
        <div className={styles.headerRow}>
          <span className={styles.headerLabel}>
            <T>Parent file suffix</T>
          </span>
          <span className={styles.headerLabel}>
            <T>Child file suffix</T>
          </span>
          <span className={styles.headerActions} />
        </div>
        <div className={styles.rows} role="list" aria-label={tx("File Nesting Rules")}>
          {rules.map((rule) => (
            <div key={rule.id} className={styles.row} role="listitem">
              <Input
                value={rule.parent}
                mono
                placeholder=".go"
                aria-label="Parent file suffix"
                onChange={(e) => update(rule.id, "parent", e.target.value)}
              />
              <Input
                value={rule.child}
                mono
                placeholder="_test.go"
                aria-label="Child file suffix"
                onChange={(e) => update(rule.id, "child", e.target.value)}
              />
              <IconButton
                icon="diff-remove"
                size="small"
                title="Remove Rule"
                aria-label="Remove Rule"
                onClick={() => remove(rule.id)}
              />
            </div>
          ))}
        </div>
        <div className={styles.footerRow}>
          <Button
            icon="plus"
            size="small"
            onClick={() => setRules((current) => [...current, draft({ parent: "", child: "" })])}
          >
            <T>Add Rule</T>
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function FileNestingDialogHost() {
  const open = useFileNestingDialogOpen();
  if (!open) return null;
  return <FileNestingDialog key={dialogSeq} />;
}
