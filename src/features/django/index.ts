/** Django: Run manage.py Task; its editor support loads with the first Python file or template. */
import { activateForLanguages } from "@/editor/languageActivation";
import { executeAction, registerActions } from "@/platform/actions";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications, registerRunAnythingProvider } from "@/workbench/contributions";
import { loadCommands, locateManage, manageRunAnything, resetManage } from "./manage";

const run = (config: RunConfig) => executeAction("run.runConfig", config);

export function activate(): () => void {
  const disposers = [
    registerRunAnythingProvider(manageRunAnything(run)),
    registerActions([
      {
        id: "django.runManageTask",
        title: "Run manage.py Task…",
        category: "Tools",
        keywords: ["django", "manage.py", "migrate", "makemigrations"],
        when: "projectOpen",
        run: async () => {
          const { manage, python } = await locateManage();
          if (!manage) {
            notifications().notify({ level: "info", title: "No manage.py in this project" });
            return;
          }
          // The commands complete once `manage.py help` answers; a failed one is tried again.
          if (python) void loadCommands(manage, python, true);
          await executeAction("runAnything.show", "manage.py ");
        },
      },
    ]),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) resetManage();
    }),
    activateForLanguages("django", ["python", "django-html"], () => import("./editor")),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
