import { executeAction, getAction } from "@/platform/actions";
import type { RunConfig, UnityTestMode } from "@/platform/ipc";
import { notifications, type RunConfigTypeContribution } from "@/workbench/contributions";

export const UNITY_CONFIG_KIND = "unity-editor";
export const UNITY_CONSOLE_KIND = "unity-console";
export const UNITY_TEST_KIND = "unity-test";
export const UNITY_CONSOLE_ID = "unity-console";
export const UNITY_EDITMODE_TEST_ID = "unity-test:editMode";
export const UNITY_PLAYMODE_TEST_ID = "unity-test:playMode";

export function unityTestConfigId(mode: UnityTestMode): string {
  return mode === "editMode" ? UNITY_EDITMODE_TEST_ID : UNITY_PLAYMODE_TEST_ID;
}

export function unityTestMode(config: Pick<RunConfig, "params">): UnityTestMode {
  return config.params?.mode === "playMode" ? "playMode" : "editMode";
}

export function unityTestFilter(config: Pick<RunConfig, "params">): string | null {
  const filter = config.params?.filter?.trim();
  return filter || null;
}

/** The detected run configuration that follows the running Unity Editor's Console output. */
export function unityConsoleConfig(): RunConfig {
  return {
    id: UNITY_CONSOLE_ID,
    name: "Unity Console",
    kind: UNITY_CONSOLE_KIND,
    command: "",
    args: [],
    cwd: null,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
  };
}

export const unityConsoleType: RunConfigTypeContribution = {
  id: UNITY_CONSOLE_KIND,
  label: "Unity Console",
  icon: "unity-connected",
  group: "Unity",
  description: "Shows the Unity Editor Console output",
  noProcess: true,
  commandOptional: true,
  fields: [],
  commandLine: () => null,
};

/** The detected EditMode or PlayMode test configuration of a Unity project. */
export function unityTestConfig(mode: UnityTestMode): RunConfig {
  return {
    id: unityTestConfigId(mode),
    name: mode === "editMode" ? "Unity EditMode Tests" : "Unity PlayMode Tests",
    kind: UNITY_TEST_KIND,
    command: "",
    args: [],
    cwd: null,
    env: {},
    detected: true,
    isTest: true,
    debugAdapter: "unity",
    params: { mode, filter: "" },
  };
}

export const unityTestType: RunConfigTypeContribution = {
  id: UNITY_TEST_KIND,
  label: "Unity Tests",
  icon: "unity-connected",
  group: "Unity",
  description: "Run EditMode or PlayMode tests from the Unity Editor",
  debugAdapter: "unity",
  isTest: true,
  noProcess: true,
  commandOptional: true,
  defaults: { mode: "editMode", filter: "" },
  fields: [
    {
      key: "mode",
      label: "Mode",
      control: "select",
      options: [
        { value: "editMode", label: "EditMode" },
        { value: "playMode", label: "PlayMode" },
      ],
    },
    {
      key: "filter",
      label: "Test name filter",
      mono: true,
      placeholder: "Namespace.Class.Method",
      hint: "Runs the tests whose name contains this text; empty runs the whole suite",
    },
  ],
  commandLine: () => null,
};

export async function showUnityAttach(config?: RunConfig): Promise<void> {
  if (!getAction("debug.attachUnity")) {
    notifications().notify({ group: "run", level: "warning", title: "Debugger is not available" });
    return;
  }
  await executeAction("debug.attachUnity", config);
}
