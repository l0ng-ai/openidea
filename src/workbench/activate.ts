/**
 * Shell services and built-in contributions. Call before `activateFeatures()`
 * so features can rely on the tool window and notification services.
 */
import { installToolWindowAvailability } from "./toolwindows/availability";
import { openPolicy } from "./projectWindow";
import { setContext } from "@/platform/context";
import { isRemoteWindow, projectLocation, useRemote } from "@/platform/remote";
import { useProject } from "@/platform/project";
import { featuresReady, featuresReadyNow } from "@/platform/startupReadiness";
import {
  provideNotificationService,
  provideToolWindowService,
  registerOverlay,
  registerStatusItem,
  registerToolWindow,
  registerWorkbenchBanner,
} from "./contributions";
import { installBrowserGuards } from "./browserGuards";
import { installDistractionFree } from "./distractionFree";
import { installPresentationMode } from "./presentationMode";
import { installZenMode } from "./zenMode";
import { installNarrowWindow } from "./narrowWindow";
import { installFileDrop } from "./fileDrop";
import { installFocusTracking } from "./focus";
import { installFocusScopeTracking } from "@/ui/focusScope";
import { clearProjectNotifications, installNotifyEvents, notificationServiceImpl } from "./notificationStore";
import { NOTIFICATIONS_TOOL_WINDOW, NotificationsToolWindow, useUnreadNotifications } from "./Notifications";
import { loadPlatformInfo } from "@/platform/platformInfo";
import { registerShellActions } from "./shellActions";
import { MainToolbarDialogHost } from "./MainToolbarDialog";
import { BackgroundTasksHost, StatusInfo, TaskStatus } from "./StatusBar";
import { installTaskEvents } from "./tasks";
import { installClearConsoleAction } from "./clearConsole";
import { installToolWindowActions } from "./toolwindows/actions";
import { installToolWindowLayoutsSync, loadProjectToolWindowLayout } from "./toolwindows/layouts";
import { installToolWindowLayoutSync, setFocusedToolWindow, toolWindowServiceImpl } from "./toolwindows/store";
import { TabColorPicker } from "./TabColorPicker";
import { ProjectIconDialog } from "./ProjectIconDialog";
import { WebConnectionBanner } from "./WebConnectionBanner";
import { installWebSessionGuard } from "./webSessionGuard";

export function activateWorkbench(): () => void {
  provideToolWindowService(toolWindowServiceImpl);
  provideNotificationService(notificationServiceImpl);
  void loadPlatformInfo();

  const syncProjectContext = () => {
    const project = useProject.getState().project;
    setContext("projectLocal", !!project && !isRemoteWindow() && !useProject.getState().lightEdit);
    setContext("projectRemote", !!project && isRemoteWindow());
    setContext("workspaceOpen", !!project?.workspace);
    setContext("projectAttached", !!project?.workspace && project.workspace.projects[0] === project.root);
    setContext("workspaceContainer", !!project?.workspace && project.workspace.projects[0] !== project.root);
    setContext("projectOpenAsk", openPolicy() === "ask");
  };
  // Synchronous so the frame's first render after opening already has the project's layout.
  let prevLocation = projectLocation(useProject.getState().project?.root);
  let layoutRequest = 0;
  const onProject = (scope: string | null) => {
    setContext("projectOpen", scope !== null);
    syncProjectContext();
    setContext("lightEdit", useProject.getState().lightEdit);
    if (scope !== null) {
      if (featuresReadyNow()) loadProjectToolWindowLayout(scope);
      else {
        // Tool windows register with their features; load the saved layout once they are all in.
        const request = ++layoutRequest;
        void featuresReady().then(() => {
          if (request !== layoutRequest) return;
          if (projectLocation(useProject.getState().project?.root) !== scope) return;
          loadProjectToolWindowLayout(scope);
        });
      }
    } else layoutRequest++;
  };
  onProject(prevLocation);
  const unsubProject = useProject.subscribe((s, prev) => {
    syncProjectContext();
    const nextLocation = projectLocation(s.project?.root);
    if (nextLocation === prevLocation && s.lightEdit === prev.lightEdit) return;
    prevLocation = nextLocation;
    // The previous project's notifications (and their actions) no longer apply.
    if (prev.project) clearProjectNotifications();
    onProject(nextLocation);
  });

  const disposers = [
    unsubProject,
    useRemote.subscribe(syncProjectContext),
    registerShellActions(),
    installToolWindowActions(),
    installClearConsoleAction(),
    installToolWindowLayoutsSync(),
    installToolWindowLayoutSync(),
    installToolWindowAvailability(),
    installDistractionFree(),
    installZenMode(),
    installPresentationMode(),
    installNarrowWindow(),
    installFocusTracking(setFocusedToolWindow),
    installFocusScopeTracking(),
    installTaskEvents(),
    installNotifyEvents(),
    installBrowserGuards(),
    installWebSessionGuard(),
    installFileDrop(),
    registerWorkbenchBanner({ id: "workbench.webConnection", component: WebConnectionBanner }),
    registerOverlay({ id: "workbench.customizeToolbar", component: MainToolbarDialogHost }),
    registerOverlay({ id: "workbench.backgroundTasks", component: BackgroundTasksHost }),
    registerOverlay({ id: "workbench.projectColor", component: TabColorPicker }),
    registerOverlay({ id: "workbench.projectIcon", component: ProjectIconDialog }),
    registerStatusItem({ id: "workbench.tasks", align: "right", priority: 0, component: TaskStatus, lightEdit: true }),
    registerStatusItem({ id: "workbench.info", align: "left", priority: 5, component: StatusInfo, lightEdit: true }),
    registerToolWindow({
      id: NOTIFICATIONS_TOOL_WINDOW,
      title: "Notifications",
      icon: "bell",
      anchor: "right",
      order: 0,
      component: NotificationsToolWindow,
      useBadge: useUnreadNotifications,
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
