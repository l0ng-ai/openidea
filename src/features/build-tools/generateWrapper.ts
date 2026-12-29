/** Generate Maven Wrapper: writes mvnw, mvnw.cmd and .mvn/wrapper via the project's Maven. */
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { syncTool } from "./store";

export async function generateMavenWrapper(pom: string | null): Promise<void> {
  const request = nextRequestId();
  try {
    await call(commands.mavenGenerateWrapper(pom ?? "", request));
    notifications().notify({
      level: "info",
      group: "maven",
      title: tx("Maven Wrapper generated"),
      body: pom ?? "",
    });
    await syncTool("maven");
  } catch (error) {
    if (isCancelled(error)) return;
    notifications().notify({
      level: "error",
      group: "maven",
      title: tx("Cannot generate Maven Wrapper"),
      body: String(error),
    });
  }
}
