/** PyCharm's Move dialog for the top-level elements of a Python module (`pythonMove.ts`). */
import { useEffect, useRef, useState } from "react";
import { Checkbox, Dialog, Icon, Input, Spinner, T } from "@/ui";
import { useTx } from "@/platform/i18n";
import { moveProblem, movePythonSymbols, type PythonMoveRequest } from "./pythonMove";
import { usePythonMoveDialog } from "./dialogStores";
// The same layout as Extract Interface: fields above a checkbox table.
import styles from "./ExtractInterfaceDialog.module.css";

const ICONS = { function: "function", class: "class", variable: "variable" } as const;

export function PythonMoveDialog() {
  const request = usePythonMoveDialog((s) => s.request);
  if (!request) return null;
  return <PythonMoveDialogInner key={request.seq} request={request} />;
}

function PythonMoveDialogInner({ request }: { request: PythonMoveRequest }) {
  const tx = useTx();
  const { symbols, file } = request;
  const [destination, setDestination] = useState(file);
  const [checked, setChecked] = useState<ReadonlySet<string>>(
    () => new Set(symbols.filter((s) => s.selected).map((s) => s.name)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const target = destination.trim();
  const problem = moveProblem(file, target, checked.size);
  const ready = !busy && !problem;
  const allChecked = checked.size === symbols.length;

  // Closing the dialog cancels a refactoring still being checked: it applies nothing.
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const close = () => {
    running.current?.abort();
    usePythonMoveDialog.setState({ request: null });
    request.view.focus();
  };
  const toggle = (name: string, on: boolean) =>
    setChecked((all) => {
      const next = new Set(all);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  const submit = async (preview: boolean) => {
    if (!ready) return;
    const run = (running.current = new AbortController());
    setBusy(true);
    setError(null);
    const names = symbols.map((s) => s.name).filter((name) => checked.has(name));
    const outcome = await movePythonSymbols(request, names, target, preview, run.signal);
    if (usePythonMoveDialog.getState().request !== request) return;
    setBusy(false);
    if (outcome.status === "done") close();
    else if (outcome.error) setError(outcome.error);
  };

  return (
    <Dialog
      open
      onClose={close}
      title="Move"
      className={styles.dialog}
      width={560}
      minWidth={350}
      minHeight={360}
      resizable="both"
      buttons={[
        { label: "Preview", role: "extra", disabled: !ready, onClick: () => void submit(true) },
        { label: "Refactor", role: "default", disabled: !ready, onClick: () => void submit(false) },
        { label: "Cancel", role: "cancel" },
      ]}
      footerStart={
        busy ? (
          <span className={styles.busy}>
            <Spinner size={12} />
            <T>Checking for conflicts…</T>
          </span>
        ) : undefined
      }
    >
      <div className={styles.body}>
        <label className={styles.field}>
          <T>From file:</T>
          <Input className={styles.source} mono readOnly value={file} />
        </label>
        <label className={styles.field}>
          <T>To file:</T>
          <Input mono data-autofocus="" value={destination} onChange={(e) => setDestination(e.target.value)} />
        </label>
        <div className={styles.memberTitle}>
          <T>Elements to Move</T>
        </div>
        <div className={styles.table} role="table" aria-label={tx("Elements to Move")}>
          <div className={styles.head} role="row">
            <div role="columnheader">
              <Checkbox
                className={styles.member}
                checked={allChecked}
                indeterminate={checked.size > 0 && !allChecked}
                onChange={(on) => setChecked(on ? new Set(symbols.map((s) => s.name)) : new Set())}
                aria-label="Select All"
                label={<T>Name</T>}
              />
            </div>
          </div>
          {symbols.map((s) => (
            <div key={s.name} className={styles.row} role="row">
              <div role="cell">
                <Checkbox
                  className={styles.member}
                  checked={checked.has(s.name)}
                  onChange={(on) => toggle(s.name, on)}
                  label={
                    <span className={styles.memberLabel} title={s.name}>
                      <Icon name={ICONS[s.kind]} size={16} />
                      <span className={styles.label}>{s.name}</span>
                    </span>
                  }
                />
              </div>
            </div>
          ))}
        </div>
        {(error ?? (target !== file && problem)) && (
          <span className={styles.error} role="alert">
            {tx(error ?? problem!)}
          </span>
        )}
      </div>
    </Dialog>
  );
}
