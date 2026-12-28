/** The module being created with New Module…; its dialog loads when one is. */
import { create } from "zustand";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import type { GeneratorPreset } from "./NewProject";

interface NewModuleRequest {
  root: string;
  directory: string;
  /** Creates with this one generator, where the user likes, instead of a module of the project. */
  preset?: GeneratorPreset;
  onCreated?: (dir: string, files: string[], jdk: string) => Promise<void>;
}

export const useNewModule = create<{ request: NewModuleRequest | null }>(() => ({ request: null }));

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
