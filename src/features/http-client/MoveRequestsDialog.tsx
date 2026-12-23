/** IDEA's Move HTTP Requests dialog (`moveRequests.ts`): the destination file and the requests to move. */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { Checkbox, Dialog, EditableCombo, Icon, Input, T } from "@/ui";
// The same layout as Move for Python: fields above a checkbox table.
import styles from "@/editor/refactor/ExtractInterfaceDialog.module.css";
import {
  moveProblem,
  moveRequests,
  otherRequestFiles,
  shownPath,
  useMoveRequestsDialog,
  type MoveRequestsRequest,
} from "./moveRequests";

export function MoveRequestsDialog() {
  const request = useMoveRequestsDialog((s) => s.request);
  if (!request) return null;
  return <MoveRequestsDialogInner key={request.seq} request={request} />;
}

function MoveRequestsDialogInner({ request }: { request: MoveRequestsRequest }) {
  const tx = useTx();
  const { path, requests } = request;
  const source = shownPath(path, path);
  const [destination, setDestination] = useState(source);
  const [files, setFiles] = useState<string[]>([]);
  const [checked, setChecked] = useState<ReadonlySet<number>>(request.selected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    otherRequestFiles(path).then(
      (found) => alive && setFiles(found),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [path]);

  const problem = moveProblem(path, destination, checked.size);
  const ready = !busy && !problem;
  const allChecked = checked.size === requests.length;

  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const close = () => {
    running.current?.abort();
    useMoveRequestsDialog.setState({ request: null });
    request.view.focus();
  };
  const toggle = (first: number, on: boolean) =>
    setChecked((all) => {
      const next = new Set(all);
      if (on) next.add(first);
      else next.delete(first);
      return next;
    });
  const submit = async () => {
    if (!ready) return;
    const run = (running.current = new AbortController());
    setBusy(true);
    setError(null);
    const outcome = await moveRequests(
      request,
      requests.filter((r) => checked.has(r.first)),
      destination,
      run.signal,
    );
    if (useMoveRequestsDialog.getState().request !== request) return;
    setBusy(false);
    if (outcome.status === "done") close();
    else if (outcome.error) setError(outcome.error);
  };
  // The combo keeps Enter for its own text; with the list closed it means Refactor, as in any field.
  const onFieldKey = (e: KeyboardEvent<HTMLElement>) => {
    const field = e.target as HTMLElement;
    if (e.key !== "Enter" || isImeKey(e.nativeEvent) || field.getAttribute("aria-expanded") !== "false") return;
    e.preventDefault();
    e.stopPropagation();
    void submit();
  };

  return (
    <Dialog
      open
      onClose={close}
      title="Move HTTP Requests"
      className={styles.dialog}
      width={560}
      minWidth={350}
      minHeight={360}
      resizable="both"
      buttons={[
        { label: "Refactor", role: "default", disabled: !ready, onClick: () => void submit() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.body}>
        <label className={styles.field}>
          <T>From file:</T>
          <Input className={styles.source} mono readOnly value={source} />
        </label>
        <div className={styles.field} onKeyDownCapture={onFieldKey}>
          <label htmlFor="http-move-destination">
            <T>To file:</T>
          </label>
          <EditableCombo
            id="http-move-destination"
            value={destination}
            options={files.map((file) => ({ value: file, label: file, verbatim: true }))}
            onChange={(value) => {
              setDestination(value);
              setError(null);
            }}
            liveEdit
            autoFocus
          />
        </div>
        <div className={styles.memberTitle}>
          <T>Requests to Move</T>
        </div>
        <div className={styles.table} role="table" aria-label={tx("Requests to Move")}>
          <div className={styles.head} role="row">
            <div role="columnheader">
              <Checkbox
                className={styles.member}
                checked={allChecked}
                indeterminate={checked.size > 0 && !allChecked}
                onChange={(on) => setChecked(on ? new Set(requests.map((r) => r.first)) : new Set())}
                aria-label="Select All"
                label={<T>Name</T>}
              />
            </div>
          </div>
          {requests.map((r) => (
            <div key={r.first} className={styles.row} role="row">
              <div role="cell">
                <Checkbox
                  className={styles.member}
                  checked={checked.has(r.first)}
                  onChange={(on) => toggle(r.first, on)}
                  label={
                    <span className={styles.memberLabel} title={r.written}>
                      <Icon name="file-http" size={16} />
                      <span className={styles.label}>{r.written}</span>
                    </span>
                  }
                />
              </div>
            </div>
          ))}
        </div>
        {(error ?? (destination !== source && problem)) && (
          <span className={styles.error} role="alert">
            {tx(error ?? problem!)}
          </span>
        )}
      </div>
    </Dialog>
  );
}
