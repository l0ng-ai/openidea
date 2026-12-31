import { expect, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";

test("JShell Console asks for the module and opens its jshell in a terminal tab", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate((root) => {
    const project = (dir: string, packaging: string) => ({
      dir,
      packaging,
      pom: `${dir}/pom.xml`,
      groupId: "com.acme",
      artifactId: dir || "acme",
      displayName: dir || "acme",
      version: "1.0",
      modules: [],
      plugins: [],
      dependencies: [],
      profiles: [],
    });
    const { handlers } = window.__ipc;
    handlers.build_model = () => ({
      maven: { projects: [project("", "pom"), project("api", "jar"), project("core", "jar")], profiles: [] },
      gradle: [],
      sbt: [],
    });
    handlers.java_resolve_launch = ({ module }) => ({
      build: "succeeded",
      classPaths: [`${root}/${String(module)}/target/classes`, "/m2/gson.jar"],
      modulePaths: [],
      outputDirs: [],
      writtenClasses: [],
      pathListSeparator: ":",
      javaExec: "/jdk/bin/java",
      errors: [],
      errorCount: 0,
      hints: [],
    });
    handlers.java_jshell = ({ classPaths }) => ({
      program: "/jdk/bin/jshell",
      classPath: (classPaths as string[]).join(":"),
    });
    handlers.term_list = () => [];
    handlers.term_spawn = () => ({ id: 1, title: "jshell", pid: 1 });
  }, ROOT);
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    void (await import(/* @vite-ignore */ actions)).executeAction("java.jshellConsole");
  });
  const dialog = page.getByRole("dialog", { name: "JShell Console: Select Module" });
  await expect(dialog.getByRole("option")).toHaveCount(2);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("tab", { name: "JShell (core)" })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.__ipc.calls.find((c) => c.cmd === "term_spawn")?.args.options))
    .toMatchObject({
      shell: "/jdk/bin/jshell",
      args: ["--class-path", `${ROOT}/core/target/classes:/m2/gson.jar`],
      cwd: ROOT,
    });
});
