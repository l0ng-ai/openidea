import type { RegExpCheck } from "./match";

export const TIME_LIMIT_MS = 2000;
/** A check that takes longer is reported as pending; the results of quicker ones replace each other directly. */
export const PENDING_AFTER_MS = 150;

export type CheckResult = RegExpCheck | { kind: "pending" | "timeout" | "failed" };

/** Checks expressions in a worker, which is stopped when a match takes too long or is no longer wanted. */
export function createChecker() {
  let report: (result: CheckResult) => void = () => {};
  let worker: Worker | null = null;
  let busy = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;

  const settle = () => {
    clearTimeout(pending);
    clearTimeout(limit);
    busy = false;
  };
  const stop = () => {
    settle();
    worker?.terminate();
    worker = null;
  };
  const start = () => {
    const task = new Worker(new URL("./match.worker.ts", import.meta.url), { type: "module" });
    task.onmessage = ({ data }: MessageEvent<"started" | RegExpCheck>) => {
      if (worker !== task) return;
      if (data === "started") {
        limit = setTimeout(() => {
          stop();
          report({ kind: "timeout" });
        }, TIME_LIMIT_MS);
        return;
      }
      settle();
      report(data);
    };
    task.onerror = () => {
      if (worker !== task) return;
      stop();
      report({ kind: "failed" });
    };
    return task;
  };

  return {
    check(source: string, flags: string, sample: string, onResult: (result: CheckResult) => void) {
      if (busy) stop();
      report = onResult;
      worker ??= start();
      busy = true;
      pending = setTimeout(() => report({ kind: "pending" }), PENDING_AFTER_MS);
      worker.postMessage({ source, flags, sample });
    },
    dispose: stop,
  };
}
