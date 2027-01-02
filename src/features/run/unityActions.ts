/** Unity Test Runner run configurations, the test-name filter shared by the Unity actions, and the filter prompt. */
import { registerActions } from "@/platform/actions";
import type { UnityTestMode } from "@/platform/ipc";
import { promptInput } from "@/workbench/inputDialogs";
import { toolWindowService } from "@/workbench/contributions";
import { isLive, loadConfigs, startRun, useRun } from "./store";
import {
  UNITY_CONSOLE_KIND,
  UNITY_TEST_KIND,
  unityConsoleConfig,
  unityTestConfig,
  unityTestFilter,
  unityTestMode,
} from "./unity";

let unityTestFilterValue = "";

/** Starts an EditMode or PlayMode run through the project's Unity test configuration. */
export async function runUnityTests(mode: UnityTestMode, filterOverride?: string | null): Promise<void> {
  if (!useRun.getState().loaded) await loadConfigs();
  const configs = useRun.getState().configs;
  const base =
    configs.find((config) => config.kind === UNITY_TEST_KIND && unityTestMode(config) === mode) ??
    unityTestConfig(mode);
  const filter =
    filterOverride === undefined
      ? (unityTestFilterValue.trim() || unityTestFilter(base) || "").trim()
      : (filterOverride ?? "").trim();
  const config = { ...base, params: { ...base.params, mode, filter } };
  await startRun(config);
}

/** Shows the Unity Editor Console output in the Run tool window, starting its live console session if needed. */
export async function showUnityConsole(): Promise<void> {
  if (!useRun.getState().loaded) await loadConfigs();
  const live = useRun
    .getState()
    .sessions.find((session) => session.config.kind === UNITY_CONSOLE_KIND && isLive(session));
  if (live) {
    useRun.setState({ activeSession: live.id });
  } else {
    const config =
      useRun.getState().configs.find((candidate) => candidate.kind === UNITY_CONSOLE_KIND) ?? unityConsoleConfig();
    await startRun(config);
  }
  try {
    toolWindowService().show("run", true);
  } catch {
    /* no workbench (tests) */
  }
}

/** Prompts for the test-name filter shared by subsequent Unity test runs. */
export async function promptUnityTestFilter(): Promise<void> {
  const value = await promptInput({
    title: "Filter Unity Tests",
    label: "Test name:",
    initial: unityTestFilterValue,
    placeholder: "Test name contains…",
    validate: () => null,
  });
  if (value === null) return;
  unityTestFilterValue = value.trim();
}

export function clearUnityTestFilter() {
  unityTestFilterValue = "";
}

export function registerUnityTestActions(): () => void {
  return registerActions([
    {
      id: "unity.runEditModeTests",
      title: "Run Unity EditMode Tests",
      description: "Runs the Unity EditMode tests in the connected Unity Editor",
      category: "Unity",
      icon: "run",
      when: "unity.pipelineConnected",
      visibleWhen: "unity.project",
      keywords: ["test", "editmode", "unity"],
      run: () => runUnityTests("editMode"),
    },
    {
      id: "unity.runPlayModeTests",
      title: "Run Unity PlayMode Tests",
      description: "Runs the Unity PlayMode tests in the connected Unity Editor",
      category: "Unity",
      icon: "run",
      when: "unity.pipelineConnected",
      visibleWhen: "unity.project",
      keywords: ["test", "playmode", "unity"],
      run: () => runUnityTests("playMode"),
    },
    {
      id: "unity.filterTests",
      title: "Filter Unity Tests",
      description: "Sets the test name filter for Unity test runs",
      category: "Unity",
      icon: "filter",
      when: "unity.project",
      visibleWhen: "unity.project",
      keywords: ["test", "filter", "unity"],
      run: promptUnityTestFilter,
    },
    {
      id: "unity.showConsole",
      title: "Unity Console",
      description: "Shows the Unity Editor Console output in the Run tool window",
      category: "Unity",
      icon: "unity-connected",
      when: "unity.project",
      visibleWhen: "unity.project",
      keywords: ["console", "log", "output", "unity"],
      run: showUnityConsole,
    },
    {
      id: "unity.clearTestFilter",
      title: "Clear Unity Test Filter",
      description: "Runs all Unity tests regardless of their name",
      category: "Unity",
      icon: "close",
      when: "unity.project",
      visibleWhen: "unity.project",
      keywords: ["test", "filter", "unity"],
      run: clearUnityTestFilter,
    },
  ]);
}
