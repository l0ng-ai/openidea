/** Jump to Source for a Maven dependency: its `<dependency>` element in a module's pom.xml. */
import { call, commands, type MavenDependency } from "@/platform/ipc";
import { editorService, notifications } from "@/workbench/contributions";

/** Opens `pom` (project-relative, or absolute in a workspace) at the declaration of `d`, or warns when it has none. */
export async function jumpToDependencyDeclaration(pom: string, d: MavenDependency): Promise<void> {
  try {
    const loc = await call(commands.mavenDependencyDeclaration(pom, { groupId: d.groupId, artifactId: d.artifactId }));
    const { start, end } = loc.range;
    await editorService().openFile(loc.path, {
      focus: true,
      selection: { line: start.line, col: start.col, endLine: end.line, endCol: end.col },
    });
  } catch (e) {
    notifications().notify({
      level: "warning",
      group: "tools",
      title: "Cannot find the declaration",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}
