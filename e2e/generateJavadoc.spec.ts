import { expect, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";

test("Generate Javadoc runs javadoc on the chosen module in the Run tool window", async ({ workbench: page }) => {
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
      classPaths: [`${root}/${String(module)}/target/classes`],
      modulePaths: [],
      outputDirs: [],
      writtenClasses: [],
      pathListSeparator: ":",
      javaExec: "/jdk/bin/java",
      errors: [],
      errorCount: 0,
      hints: [],
    });
    handlers.java_javadoc = ({ options }) => {
      const { args, output } = options as { args: string[]; output: string };
      return {
        program: "/jdk/bin/javadoc",
        args: [...args, "@/tmp/argfile"],
        sources: 3,
        index: `${output}/index.html`,
      };
    };
  }, ROOT);
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    void (await import(/* @vite-ignore */ actions)).executeAction("java.generateJavadoc");
  });
  const dialog = page.getByRole("dialog", { name: "Generate Javadoc" });
  await expect(dialog.getByRole("textbox", { name: "Output directory" })).toBeFocused();
  await expect(dialog.getByRole("button", { name: "Generate" })).toBeDisabled();
  await page.keyboard.type("/docs/api");
  await dialog.getByRole("button", { name: "Module" }).click();
  await page.getByRole("option", { name: "core" }).click();
  await dialog.getByRole("textbox", { name: "Output directory" }).press("Enter");
  await expect(dialog).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => window.__ipc.calls.find((c) => c.cmd === "java_javadoc")?.args.options))
    .toMatchObject({ module: "core", output: "/docs/api", args: ["-protected"] });
  await expect
    .poll(() => page.evaluate(() => window.__ipc.calls.find((c) => c.cmd === "run_start")?.args.config))
    .toMatchObject({ name: "Javadoc (core)", command: "/jdk/bin/javadoc", args: ["-protected", "@/tmp/argfile"] });
});
