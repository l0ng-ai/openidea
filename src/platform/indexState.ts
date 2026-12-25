import { onIdeEvent } from "./ipc";

/**
 * Calls `fn` when the files the index lists may have changed: a scan ended, or the file count
 * moved. The index also reports idle after an update that only changed contents (a running
 * app appending to an ignored log), which lists nothing new; those don't call `fn`. Files
 * renamed in place keep the count: watch `fsChanged` for them.
 */
export function onIndexListChanged(fn: () => void): () => void {
  let files: number | undefined;
  let scanning = false;
  return onIdeEvent("indexState", (e) => {
    if (e.indexing) {
      scanning = true;
      return;
    }
    if (!scanning && e.files === files) return;
    scanning = false;
    files = e.files;
    fn();
  });
}
