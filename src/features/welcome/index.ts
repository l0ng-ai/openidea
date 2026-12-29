/** Welcome screen, recent projects (File › Open Recent) and reopening the last project on startup. */
import { registerActions } from "@/platform/actions";
import { onIdeEvent } from "@/platform/ipc";
import { loadRecent } from "./recent";
import { lazyComponent } from "@/ui";
import {
  provideProjectMenu,
  provideProjectPopup,
  provideWelcomeView,
  registerOverlay,
  registerRunAnythingProvider,
} from "@/workbench/contributions";
import { openProjectMenu } from "./RecentList";
import { RecentProjectsPopup, showRecentProjectsPopup } from "./RecentProjectsPopup";
import { projectsRunAnything } from "./runAnything";
import { reopenLastProject, trackSession } from "./session";
import { WelcomeView } from "./WelcomeView";

export function activate(): () => void {
  const disposers = [
    trackSession(),
    onIdeEvent("windowGroupsChanged", () => void loadRecent()),
    provideWelcomeView(WelcomeView),
    provideProjectPopup(lazyComponent(() => import("./ProjectPopup").then((m) => m.ProjectPopup), { prefetch: true })),
    provideProjectMenu(openProjectMenu),
    registerOverlay({ id: "welcome.recentProjects", component: RecentProjectsPopup }),
    registerRunAnythingProvider(projectsRunAnything),
    registerActions([
      {
        id: "welcome.recentProjects",
        title: "Manage Projects…",
        category: "File",
        icon: "folder",
        keywords: ["recent projects", "open recent", "projects"],
        run: showRecentProjectsPopup,
      },
      {
        id: "file.openRecent",
        title: "Open Recent…",
        category: "File",
        icon: "history",
        keywords: ["recent projects", "reopen"],
        run: showRecentProjectsPopup,
      },
    ]),
  ];
  void reopenLastProject();
  return () => disposers.reverse().forEach((d) => d());
}
