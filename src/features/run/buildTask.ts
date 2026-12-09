import { executeAction, getAction } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";

/** The last before-launch build asked for, while one is still running or waiting. */
let last: Promise<string | null> | null = null;

/**
 * Runs a before-launch build and returns why it failed, or `null`. The builds of configurations
 * started together (a Compound) run one after another; cancelling one cancels the waiting ones.
 */
export function buildTask(action: string, arg: unknown): Promise<string | null> {
  // A build that is no longer running (its project was closed) may never answer: don't wait for it.
  const task =
    last && getContext()["build.running"]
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
