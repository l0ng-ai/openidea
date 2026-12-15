/** Controls the running Unity Editor of a Unity project (its OpenIDEA package answers). */
import { registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { lazyComponent } from "@/ui";
import {
  registerStatusItem,
  registerTitleItem,
  registerToolWindow,
  toolWindowService,
} from "@/workbench/contributions";
import { UnityProjectModelView } from "./UnityProjectModelView";
import { UnityPipelineStatus, UnityTitleItem } from "./UnityTitleItem";
import { UNITY_TESTS, clearUnityTestFilter, promptUnityTestFilter, runUnityTests, watchUnityTests } from "./tests";
import {
  CAN_PLAY,
  CONNECTED,
  PACKAGE,
  PIPELINE_CONNECTED,
  PLAYING,
  PROJECT,
  addPackage,
  recompileScripts,
  sendToUnity,
  useUnity,
  watchUnityEditor,
  watchUnityPipeline,
} from "./store";

const connected = () => {
  const { state } = useUnity.getState();
  return state.kind === "connected" ? state : null;
};

/** The toolbar buttons and the polling exist only while a Unity project is open. */
function trackProject(): () => void {
  let root: string | null = null;
  let dispose: (() => void)[] = [];
  const sync = () => {
    const { project } = useProject.getState();
    const next = project?.unity ? project.root : null;
    // An unreadable manifest keeps the action: it says what is wrong.
    setContext(PACKAGE, !!project?.unity && project.trusted && project.unity.package !== "installed");
    if (next === root) return;
    dispose.forEach((d) => d());
    root = next;
    dispose = next
      ? [
          watchUnityEditor(),
          watchUnityPipeline(),
          registerStatusItem({
            id: "unity.pipeline",
            title: "Unity Editor",
            align: "right",
            priority: 4,
            component: UnityPipelineStatus,
          }),
          registerToolWindow({
            id: "unityProject",
            title: "Unity Project",
            icon: "unity-connected",
            anchor: "right",
            order: 32,
            component: UnityProjectModelView,
          }),
          watchUnityTests(),
          registerTitleItem({
            id: "unity.controls",
            title: "Unity Editor",
            icon: "unity-connected",
            align: "right",
            priority: 1,
            component: UnityTitleItem,
          }),
        ]
      : [];
  };
  sync();
  const unsubscribe = useProject.subscribe(sync);
  return () => {
    unsubscribe();
    setContext(PACKAGE, false);
    dispose.forEach((d) => d());
  };
}

export function activate(): () => void {
  const disposers = [
    registerActions([
      {
        id: "unity.showProjectModel",
        title: "Show Unity Project Model",
        description: "Show the Unity project's editor version, installed packages and assembly definition graph",
        category: "Unity",
        icon: "unity-connected",
        when: PROJECT,
        visibleWhen: PROJECT,
        keywords: ["unity", "asmdef", "assembly", "packages", "project model"],
        run: () => toolWindowService().show("unityProject", true),
      },
      {
        id: "unity.play",
        title: "Play or Stop in Unity",
        description: "Enters or leaves Play mode in the Unity Editor",
        category: "Unity",
        icon: "run",
        when: CAN_PLAY,
        visibleWhen: PROJECT,
        keywords: ["play mode", "edit mode", "stop"],
        toggled: () => !!connected()?.playing,
        run: () => sendToUnity(connected()?.playing ? "stop" : "play"),
      },
      {
        id: "unity.pause",
        title: "Pause or Resume in Unity",
        description: "Pauses or resumes Play mode in the Unity Editor",
        category: "Unity",
        icon: "pause",
        when: CONNECTED,
        visibleWhen: PROJECT,
        keywords: ["play mode"],
        toggled: () => !!connected()?.paused,
        run: () => sendToUnity(connected()?.paused ? "unpause" : "pause"),
      },
      {
        id: "unity.step",
        title: "Step One Frame in Unity",
        description: "Advances Play mode by one frame and pauses",
        category: "Unity",
        icon: "unity-step",
        when: PLAYING,
        visibleWhen: PROJECT,
        keywords: ["play mode", "frame"],
        run: () => sendToUnity("step"),
      },
      {
        id: "unity.refresh",
        title: "Refresh Unity Assets",
        description: "Saves all files, then has the Unity Editor import changes and compile",
        category: "Unity",
        icon: "unity-refresh",
        when: CONNECTED,
        visibleWhen: PROJECT,
        keywords: ["import", "compile", "reload"],
        run: () => sendToUnity("refresh"),
      },
      {
        id: "unity.recompile",
        title: "Recompile Scripts",
        description: "Saves all files, then has the Unity Editor recompile scripts",
        category: "Unity",
        icon: "unity-refresh",
        when: PIPELINE_CONNECTED,
        visibleWhen: PROJECT,
        keywords: ["compile", "reload", "domain", "pipeline"],
        run: recompileScripts,
      },
      {
        id: "unity.runEditModeTests",
        title: "Run Unity EditMode Tests",
        description: "Runs the Unity EditMode tests in the connected Unity Editor",
        category: "Unity",
        icon: "run",
        when: PIPELINE_CONNECTED,
        visibleWhen: PROJECT,
        keywords: ["test", "editmode", "unity"],
        run: () => runUnityTests("editMode"),
      },
      {
        id: "unity.runPlayModeTests",
        title: "Run Unity PlayMode Tests",
        description: "Runs the Unity PlayMode tests in the connected Unity Editor",
        category: "Unity",
        icon: "run",
        when: PIPELINE_CONNECTED,
        visibleWhen: PROJECT,
        keywords: ["test", "playmode", "unity"],
        run: () => runUnityTests("playMode"),
      },
      {
        id: "unity.filterTests",
        title: "Filter Unity Tests",
        description: "Sets the test name filter for Unity test runs",
        category: "Unity",
        icon: "filter",
        when: PROJECT,
        visibleWhen: PROJECT,
        keywords: ["test", "filter", "unity"],
        run: promptUnityTestFilter,
      },
      {
        id: "unity.clearTestFilter",
        title: "Clear Unity Test Filter",
        description: "Runs all Unity tests regardless of their name",
        category: "Unity",
        icon: "close",
        when: PROJECT,
        visibleWhen: PROJECT,
        keywords: ["test", "filter", "unity"],
        run: clearUnityTestFilter,
      },
      {
        id: "unity.addPackage",
        title: "Add or Update OpenIDEA Package",
        description: "Adds the OpenIDEA package to the Unity project's manifest, or raises its version",
        category: "Unity",
        when: PACKAGE,
        visibleWhen: PACKAGE,
        keywords: ["install", "manifest", "upm"],
        run: addPackage,
      },
    ]),
    registerToolWindow({
      id: UNITY_TESTS,
      title: "Unity Tests",
      icon: "toolwindow-unit-tests",
      anchor: "bottom",
      stripe: "onUse",
      order: 8,
      component: lazyComponent(() => import("./UnityTestsView").then((m) => m.UnityTestsView)),
    }),
    trackProject(),
  ];
  return () => disposers.forEach((d) => d());
}
