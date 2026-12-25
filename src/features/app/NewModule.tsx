import { create } from "zustand";
import { useEffect, useState } from "react";
import { call, commands } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { isSameOrInside } from "@/platform/paths";
import {
  linkMavenModule,
  mavenParentOptions,
  moduleBuildFiles,
  withNewModule,
  type MavenParentOption,
} from "@/platform/projectModules";
import { NewProjectDialog, type GeneratorPreset } from "./NewProject";

interface NewModuleRequest {
  root: string;
  directory: string;
  /** Creates with this one generator, where the user likes, instead of a module of the project. */
  preset?: GeneratorPreset;
  onCreated?: (dir: string, files: string[], jdk: string) => Promise<void>;
}

const useNewModule = create<{ request: NewModuleRequest | null }>(() => ({ request: null }));

async function rewriteDocument(path: string, text: string) {
  const doc = await call(commands.docOpen(path));
  try {
    const length = [...doc.text].reduce((count, character) => count + character.length, 0);
    if (doc.text !== text) {
      await call(commands.docEdit(doc.id, doc.version, { changes: [{ from: 0, to: length, insert: text }] }));
      await call(commands.docSave(doc.id));
    }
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
        const files = (await call(commands.fsReadDir(dir))).map((file) => file.name);
        if (useProject.getState().project?.root !== request.root) return close();
        const jdk = values?.jdk ?? "";
        const parentPath = values?.mavenParent;
        const childPom = files.includes("pom.xml") ? `${dir}/pom.xml` : null;
        const parent = typeof parentPath === "string" ? mavenParents.find((p) => p.value === parentPath) : undefined;
        if (childPom && parent) {
          const [parentDoc, childDoc] = await Promise.all([
            call(commands.docOpen(parent.value)),
            call(commands.docOpen(childPom)),
          ]);
          try {
            const linked = linkMavenModule(parentDoc.text, childDoc.text, parent, parent.value, childPom);
            await rewriteDocument(parent.value, linked.parentText);
            await rewriteDocument(childPom, linked.childText);
          } finally {
            void commands.docClose(parentDoc.id);
            void commands.docClose(childDoc.id);
          }
          await executeAction("maven.reload");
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
        close();
      }}
    />
  );
}
