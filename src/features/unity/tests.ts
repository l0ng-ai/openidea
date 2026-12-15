/** Unity Test Runner runs (EditMode and PlayMode), their results, and the test-name filter. */
import { create } from "zustand";
import { TestResults, type TestEvent, type TestStatus } from "@/features/run/testing";
import { call, commands, onIdeEvent, type UnityTestCase, type UnityTestMode, type UnityTestRun } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { promptInput } from "@/workbench/inputDialogs";

export const UNITY_TESTS = "unityTests";

interface State {
  run: UnityTestRun | null;
  filter: string;
  results: TestResults;
  version: number;
}

const ZERO_SUMMARY = { total: 0, passed: 0, failed: 0, skipped: 0, inconclusive: 0 };

const initial = (): State => ({ run: null, filter: "", results: new TestResults(), version: 0 });
export const useUnityTests = create<State>(initial);

function testPath(fullName: string): string[] {
  return fullName.split(".").filter(Boolean);
}

function testStatus(status: UnityTestCase["status"]): Exclude<TestStatus, "running"> {
  if (status === "passed") return "passed";
  if (status === "failed") return "failed";
  return "skipped";
}

/** Folds a backend Unity test run into the shared test-results tree model. */
export function unityTestResults(run: UnityTestRun, root: string | null): TestResults {
  const results = new TestResults();
  const events: TestEvent[] = [];
  for (const item of run.results) {
    const path = testPath(item.fullName);
    if (!path.length) continue;
    events.push({ type: "start", path });
    events.push({ type: "result", path, status: testStatus(item.status), durationMs: item.durationMs });
    if (item.location) {
      const absolute = item.location.file;
      const relative = root && absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : absolute;
      events.push({
        type: "location",
        path,
        location: { path: relative, line: item.location.line, col: item.location.column, resolve: "path" },
      });
    }
    if (item.status === "failed") {
      for (const line of (item.message ?? "").split(/\r?\n/).filter(Boolean)) {
        events.push({ type: "output", path, line, failure: true });
      }
      for (const line of (item.stackTrace ?? "").split(/\r?\n/).filter(Boolean)) {
        events.push({ type: "output", path, line, failure: true });
      }
    }
  }
  if (run.status !== "running") {
    events.push({
      type: "summary",
      passed: run.summary.passed,
      failed: run.summary.failed,
      skipped: run.summary.skipped,
      durationMs: run.durationMs,
    });
    events.push({ type: "end" });
  }
  results.apply(events);
  return results;
}

function applyRun(run: UnityTestRun, root: string | null) {
  const results = unityTestResults(run, root);
  useUnityTests.setState((state) => ({ run, results, version: state.version + 1 }));
}

function resetUnityTests() {
  useUnityTests.setState(initial());
}

/** Follows Unity Test Runner updates for the open project until the returned function is called. */
export function watchUnityTests(): () => void {
  const project = useProject.getState().project;
  let trusted = project?.trusted ?? false;
  const root = project?.root ?? null;
  const offRun = onIdeEvent("unityTests", (event) => {
    if (!trusted) return;
    applyRun(event.run, root);
  });
  const offTrust = onIdeEvent("projectTrustChanged", (event) => {
    if (event.root !== root) return;
    trusted = event.trusted;
    if (!trusted) resetUnityTests();
  });
  return () => {
    offRun();
    offTrust();
    resetUnityTests();
  };
}

/** Starts an EditMode or PlayMode run in the Unity Editor, with the current or given test-name filter. */
export async function runUnityTests(mode: UnityTestMode, filterOverride?: string | null): Promise<UnityTestRun | null> {
  const root = useProject.getState().project?.root ?? null;
  const state = useUnityTests.getState();
  if (state.run?.status === "running") return null;
  const filter = (filterOverride === undefined ? state.filter : (filterOverride ?? "")).trim();
  const pending: UnityTestRun = {
    mode,
    filter: filter || null,
    status: "running",
    summary: { ...ZERO_SUMMARY },
    results: [],
    durationMs: 0,
    message: null,
  };
  useUnityTests.setState({ run: pending, results: new TestResults(), version: state.version + 1 });
  try {
    const run = await call(commands.unityRunTests(mode, filter || null));
    if (useProject.getState().project?.root !== root) return null;
    applyRun(run, root);
    return run;
  } catch (error) {
    if (useProject.getState().project?.root !== root) return null;
    const message = error instanceof Error ? error.message : String(error);
    const failed: UnityTestRun = { ...pending, status: "failed", message };
    applyRun(failed, root);
    return failed;
  }
}

/** Prompts for the test-name filter shared by subsequent Unity test runs. */
export async function promptUnityTestFilter(): Promise<void> {
  const current = useUnityTests.getState().filter;
  const value = await promptInput({
    title: "Filter Unity Tests",
    label: "Test name:",
    initial: current,
    placeholder: "Test name contains…",
    validate: () => null,
  });
  if (value === null) return;
  useUnityTests.setState({ filter: value.trim() });
}

export function clearUnityTestFilter() {
  useUnityTests.setState({ filter: "" });
}
