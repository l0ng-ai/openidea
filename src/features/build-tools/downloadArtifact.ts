/** Downloads sources or javadoc of a Maven dependency via the project's Maven settings. */
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";

export interface DownloadArtifactArg {
  pom: string;
  groupId: string;
  artifactId: string;
  version: string;
  classifier: "sources" | "javadoc";
}

export function downloadArtifactArg(value: unknown): DownloadArtifactArg | null {
  const arg = value as Partial<DownloadArtifactArg> | null | undefined;
  if (
    !arg ||
    typeof arg.pom !== "string" ||
    typeof arg.groupId !== "string" ||
    typeof arg.artifactId !== "string" ||
    typeof arg.version !== "string" ||
    (arg.classifier !== "sources" && arg.classifier !== "javadoc")
  ) {
    return null;
  }
  return arg as DownloadArtifactArg;
}

export async function downloadMavenArtifact(arg: DownloadArtifactArg): Promise<void> {
  const javadoc = arg.classifier === "javadoc";
  const request = nextRequestId();
  try {
    const path = await call(
      commands.mavenDownloadArtifact(arg.pom, arg.groupId, arg.artifactId, arg.version, arg.classifier, request),
    );
    if (path) {
      notifications().notify({
        level: "info",
        group: "maven",
        title: javadoc ? "Javadoc attachment downloaded" : "Sources attachment downloaded",
        body: `${arg.groupId}:${arg.artifactId}:${arg.version}`,
      });
    } else {
      notifications().notify({
        level: "info",
        group: "maven",
        title: javadoc ? "Javadoc not found" : "Sources not found",
        body: javadoc
          ? "No javadoc jar is published for this artifact."
          : "No sources jar is published for this artifact.",
      });
    }
  } catch (error) {
    if (isCancelled(error)) return;
    notifications().notify({
      level: "error",
      group: "maven",
      title: javadoc ? "Cannot download Javadoc" : "Cannot download Sources",
      body: String(error),
    });
  }
}
