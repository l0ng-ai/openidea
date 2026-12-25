import { create } from "zustand";
import { useEffect, useState } from "react";
import { call, commands } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { isSameOrInside } from "@/platform/paths";
import {
  mavenParentDir,
  mavenParentOptions,
  relativeMavenPath,
  withMavenModule,
  withMavenParent,
  type MavenParentOption,
} from "@/platform/mavenParent";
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

/** Edits a POM through its document, so one open in an editor changes there too. */
async function editPom(path: string, edit: (text: string) => string) {
  const doc = await call(commands.docOpen(path));
  try {
    const insert = edit(doc.text);
    if (insert === doc.text) return;
    await call(commands.docEdit(doc.id, doc.version, { changes: [{ from: 0, to: doc.text.length, insert }] }));
    await call(commands.docSave(doc.id));
  } finally {
    void commands.docClose(doc.id);
  }
}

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
  const [mavenParents, setMavenParents] = useState<MavenParentOption[]>([]);
  useEffect(() => {
    if (!request || root !== request.root) return;
    let live = true;
    void call(commands.buildModel())
      .then((model) => live && setMavenParents(mavenParentOptions(model, request.root)))
      .catch(() => live && setMavenParents([]));
    return () => {
      live = false;
    };
  }, [request, root]);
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
      mavenParents={mavenParents}
      onClose={close}
      onCreated={async (dir, values) => {
        if (useProject.getState().project?.root !== request.root) return close();
        let files = (await call(commands.fsReadDir(dir))).map((file) => file.name);
        if (useProject.getState().project?.root !== request.root) return close();
        const jdk = values?.jdk ?? "";
        const parent = files.includes("pom.xml")
          ? mavenParents.find((option) => option.value === values?.mavenParent)
          : undefined;
        if (parent) {
          await editPom(`${dir}/pom.xml`, (text) =>
            withMavenParent(text, parent, relativeMavenPath(dir, parent.value)),
          );
          await editPom(parent.value, (text) => withMavenModule(text, relativeMavenPath(mavenParentDir(parent), dir)));
          // The parent brings the module in: it is no Maven project of its own.
          files = files.filter((file) => file !== "pom.xml");
        }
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
        if (parent) await executeAction("maven.reload");
        close();
      }}
    />
  );
}
