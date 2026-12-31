/** Tools › Generate Javadoc…: the JDK's `javadoc` over the sources of a Java module. */
import { activeEditor } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { jvmModuleDir } from "@/platform/javaLaunch";
import { jvmModules, moduleOf } from "@/platform/jvmModules";
import { basename, relativePath, useProject } from "@/platform/project";
import { lazyComponent } from "@/ui";
import { registerOverlay } from "@/workbench/contributions";
import { ACTION, notify } from "./generate";
import { closeJavadocDialog, useJavadocDialog } from "./model";

async function openDialog(): Promise<void> {
  const { project } = useProject.getState();
  if (!project) return;
  const { root } = project;
  try {
    const path = activeEditor()?.ctx.path;
    const file = path ? relativePath(root, path) : null;
    let modules = jvmModules(await call(commands.buildModel()), project.name);
    if (useProject.getState().project?.root !== root) return;
    if (!modules.length) {
      const dir = file === null ? "" : jvmModuleDir(file);
      modules = [{ dir, name: dir ? basename(dir) : project.name }];
    }
    useJavadocDialog.setState({ request: { root, modules, module: moduleOf(file, modules) ?? modules[0]! } });
  } catch (e) {
    notify({
      level: "error",
      title: "Couldn't generate the Javadoc",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

export function activate(): () => void {
  const disposers = [
    registerOverlay({
      id: "java.javadoc",
      component: lazyComponent(async () => (await import("./JavadocDialog")).JavadocDialogHost),
    }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) closeJavadocDialog();
    }),
    registerActions([
      {
        id: ACTION,
        title: "Generate Javadoc…",
        description: "Runs the JDK's javadoc on the sources of a Java module and opens the generated pages.",
        category: "Java",
        when: "projectOpen",
        keywords: ["javadoc", "documentation", "api", "html", "java"],
        run: () => openDialog(),
      },
    ]),
  ];
  return () => {
    for (const dispose of disposers) dispose();
    closeJavadocDialog();
  };
}
