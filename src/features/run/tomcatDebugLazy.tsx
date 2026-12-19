/** Lazy DebugSessionExtension for Tomcat so TomcatSessionPanel + ConsoleView stay off startup. */
import type { ReactNode } from "react";
import type { RunConfig, RunId } from "@/platform/ipc";
import { lazyComponent } from "@/ui";
import type { DebugSessionExtension } from "@/workbench/contributions";

const TomcatDebugServerTab = lazyComponent(() => import("./TomcatSessionPanel").then((m) => m.TomcatDebugServerTab));
const TomcatDebugDeploymentTab = lazyComponent(() =>
  import("./TomcatSessionPanel").then((m) => m.TomcatDebugDeploymentTab),
);
const TomcatDebugLogTab = lazyComponent(() => import("./TomcatSessionPanel").then((m) => m.TomcatDebugLogTab));

export function tomcatDebugExtension(config: RunConfig, processId: RunId | null): DebugSessionExtension {
  return {
    consoleLabel: "Server",
    consolePane: (fallback?: ReactNode) => (
      <TomcatDebugServerTab config={config} processId={processId} fallback={fallback} />
    ),
    extraTabs: [
      {
        id: "tomcat-deployment",
        label: "Deployment",
        render: () => <TomcatDebugDeploymentTab config={config} processId={processId} />,
      },
      {
        id: "tomcat-localhost",
        label: "Tomcat Localhost Log",
        render: () => <TomcatDebugLogTab config={config} processId={processId} logKind="localhost" />,
      },
      {
        id: "tomcat-catalina",
        label: "Tomcat Catalina Log",
        render: () => <TomcatDebugLogTab config={config} processId={processId} logKind="catalina" />,
      },
    ],
  };
}
