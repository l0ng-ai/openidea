/** The server's tabs in the debugger, loaded with the first Tomcat debug session. */
import type { ReactNode } from "react";
import type { RunConfig, RunId } from "@/platform/ipc";
import { lazyComponent } from "@/ui";
import type { DebugSessionExtension } from "@/workbench/contributions";
import type { TomcatLogKind } from "./tomcatSession";

interface TabProps {
  config: RunConfig;
  processId: RunId | null;
}
const panel = () => import("./TomcatSessionPanel");
const TomcatDebugServerTab = lazyComponent<TabProps & { fallback?: ReactNode }>(() =>
  panel().then((m) => m.TomcatDebugServerTab),
);
const TomcatDebugDeploymentTab = lazyComponent<TabProps>(() => panel().then((m) => m.TomcatDebugDeploymentTab));
const TomcatDebugLogTab = lazyComponent<TabProps & { logKind: TomcatLogKind }>(() =>
  panel().then((m) => m.TomcatDebugLogTab),
);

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
