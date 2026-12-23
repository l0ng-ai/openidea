import { create } from "zustand";
import { useEffect } from "react";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isSameOrInside } from "@/platform/paths";
import { moduleBuildFiles, withNewModule } from "@/platform/projectModules";
import { NewProjectDialog, type GeneratorPreset } from "./NewProject";

interface NewModuleRequest {
  root: string;
  directory: string;
  /** Creates with this one generator, where the user likes, instead of a module of the project. */
  preset?: GeneratorPreset;
  onCreated?: (dir: string, files: string[], jdk: string) => Promise<void>;
}

const useNewModule = create<{ request: NewModuleRequest | null }>(() => ({ request: null }));

export function showNewModule(arg?: unknown) {
  const root = useProject.getState().project?.root;
  if (!root) return;
  const options = arg && typeof arg === "object" ? (arg as Partial<NewModuleRequest>) : {};
  const directory = typeof arg === "string" ? arg : options.directory;
  useNewModule.setState({
    request: {
      root,
      directory: directory && (options.preset || isSameOrInside(directory, root)) ? directory : root,
      preset: options.preset,
      onCreated: typeof options.onCreated === "function" ? options.onCreated : undefined,
    },
  });
}

export function NewModuleOverlay() {
  const request = useNewModule((s) => s.request);
  const root = useProject((s) => s.project?.root);
  useEffect(() => {
    if (request && root !== request.root) useNewModule.setState({ request: null });
  }, [request, root]);
  if (!request || root !== request.root) return null;
  const close = () => useNewModule.setState({ request: null });
  return (
    <NewProjectDialog
      moduleRoot={request.preset ? undefined : request.root}
      preset={request.preset}
      location={request.directory}
      onClose={close}
      onCreated={async (dir, values) => {
        if (useProject.getState().project?.root !== request.root) return close();
        const files = (await call(commands.fsReadDir(dir))).map((file) => file.name);
        if (useProject.getState().project?.root !== request.root) return close();
        const jdk = values?.jdk ?? "";
        if (request.onCreated) await request.onCreated(dir, files, jdk);
        else {
          const settings = await commands.settingsGet();
          const structure = withNewModule(settings.projectStructure, request.root, dir, jdk);
          const build = moduleBuildFiles(request.root, dir, files);
          if (build.maven) {
            const links = settings.languages.java.maven?.linkedProjects ?? [];
            await call(
              commands.settingsSet(
                "project",
                "languages.java.maven.linkedProjects",
                JSON.stringify([...new Set([...links, build.maven])]),
              ),
            );
          }
          if (build.gradle) {
            const links = settings.languages.java.gradle?.linkedProjects ?? [request.root];
            await call(
              commands.settingsSet(
                "project",
                "languages.java.gradle.linkedProjects",
                JSON.stringify([...new Set([...links, build.gradle])]),
              ),
            );
          }
          const updated = await call(commands.settingsSet("project", "projectStructure", JSON.stringify(structure)));
          useProject.setState({ settings: updated });
        }
        close();
      }}
    />
  );
}
