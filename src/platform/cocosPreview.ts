import type { ProjectInfo } from "@/bindings";
import { creatorProject } from "./assetMetadata";
import { commandsRunElsewhere } from "./choosePath";
import { isRemoteWindow } from "./remote";
import { isWebMode } from "./webBridge";

/** Creator preview discovery and attachment run on the local desktop only. */
export function canUseCocosPreview(project: ProjectInfo | null): boolean {
  return (
    !!project?.trusted && !!creatorProject(project) && !isRemoteWindow() && !isWebMode() && !commandsRunElsewhere()
  );
}
