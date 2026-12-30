import { creatorProject } from "@/platform/assetMetadata";
import { clearContext, setContext } from "@/platform/context";
import { canUseCocosPreview } from "@/platform/cocosPreview";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { useWebConnection } from "@/platform/webBridge";
import { registerRunConfigType, runConfigurationsChanged } from "@/workbench/contributions";
import config from "@/platform/cocosDebug.json";

export function activate(): () => void {
  setContext("cocos.nativeSupport", true);
  let previews: (() => void)[] = [];
  let previousRoot: string | undefined;
  const sync = () => {
    const { project, opening } = useProject.getState();
    const available = !opening && canUseCocosPreview(project);
    const changed = available !== previews.length > 0;
    setContext("cocos.project", !opening && !!project?.trusted && !!creatorProject(project));
    setContext("cocos.previewAvailable", available);
    if (!available) {
      for (const remove of previews) remove();
      previews = [];
    } else if (!previews.length) {
      previews = [config.debugConfiguration, config.gameViewConfiguration].map((preview) =>
        registerRunConfigType({
          ...preview,
          debugOnly: true,
          fields: [],
          commandLine: () => null,
        }),
      );
    }
    // Opening another root already reloads configurations. Engine markers can change in place.
    if (changed && project && project.root === previousRoot) runConfigurationsChanged();
    previousRoot = project?.root;
  };
  sync();
  const stopProject = useProject.subscribe(sync);
  const stopRemote = useRemote.subscribe(sync);
  const stopWeb = useWebConnection.subscribe(sync);
  return () => {
    stopRemote();
    stopWeb();
    stopProject();
    for (const remove of previews) remove();
    clearContext("cocos.project");
    clearContext("cocos.previewAvailable");
    clearContext("cocos.nativeSupport");
  };
}
