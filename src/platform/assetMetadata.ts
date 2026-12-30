import type { ProjectInfo } from "@/bindings";
import { ipcPath } from "./paths";

type EngineProject = Pick<ProjectInfo, "unity" | "unreal" | "cocos">;

/** Native Unity and Unreal detection take precedence if engine markers overlap. */
export function creatorProject(project: EngineProject | null) {
  return project?.unity || project?.unreal ? null : (project?.cocos ?? null);
}

/** Only sidecars inside the editor's asset directory participate in file and Git operations. */
export function assetMetadata(project: (EngineProject & { root: string | null }) | null) {
  if (!project?.root) return null;
  const root = ipcPath(project.root).replace(/\/$/, "");
  if (project.unity) return { assets: `${root}/Assets`, suffix: ".meta" };
  const cocos = creatorProject(project);
  if (cocos) return { assets: `${root}/${cocos.assetRoot}`, suffix: cocos.metaSuffix };
  return null;
}
