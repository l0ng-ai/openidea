import { executeAction, getAction } from "@/platform/actions";
import { getContext, setContext, useContextKeys } from "@/platform/context";

/** The last before-launch build asked for, while one is still running or waiting. */
let last: Promise<string | null> | null = null;

// A build and its action end in the same tick. One still unanswered a tick after the Build tool
// window stopped building belongs to a window that was reset (its project closed): later builds
// must not wait for it.
useContextKeys.subscribe((now, before) => {
  const stale = last;
  if (!stale || !before["build.running"] || now["build.running"]) return;
  setTimeout(() => {
    if (last === stale && !getContext()["build.running"]) last = null;
  }, 0);
});

/**
 * Runs a before-launch build and returns why it failed, or `null`. The builds of configurations
 * started together (a Compound) run one after another; cancelling one cancels the waiting ones.
 */
export function buildTask(action: string, arg: unknown): Promise<string | null> {
  const task = last
    ? last.catch(() => null).then((error) => (error === "Build cancelled" ? error : dispatch(action, arg)))
    : dispatch(action, arg);
  last = task;
  const done = () => {
    if (last === task) last = null;
  };
  task.then(done, done);
  return task;
}

/** Dispatches an awaitable build and consumes only its fresh completion status. */
async function dispatch(action: string, arg: unknown): Promise<string | null> {
  if (!getAction(action)) return "Building is not available";
  if (getContext()["build.running"]) return "A build is already running";
  setContext("build.lastStatus", null);
  if (!(await executeAction(action, arg))) return "A build is already running";
  switch (getContext()["build.lastStatus"]) {
    case "success":
      return null;
    case "cancelled":
      return "Build cancelled";
    case "failed":
      return "Build failed";
    default:
      return "Build did not start";
  }
}
