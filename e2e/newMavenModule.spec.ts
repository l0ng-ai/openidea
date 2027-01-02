import { expect, stubDesktop, stubSettingsWrites, test } from "./fixtures";

const choice = (id: string, label: string, options: { value: string; label: string }[]) => ({
  id,
  label,
  default: options[0]!.value,
  hint: "",
  visible: {},
  remember: false,
  kind: { type: "choice", segmented: true, options },
});
const java = {
  id: "java",
  name: "Java",
  group: "Java",
  icon: "project-java",
  order: 1,
  description: "",
  git: true,
  directory: null,
  dynamic: false,
  platforms: [],
  section: "",
  namePattern: null,
  fields: [
    choice("build", "Build system:", [
      { value: "maven", label: "Maven" },
      { value: "gradle", label: "Gradle" },
    ]),
  ],
};
const maven = (dir: string, artifactId: string) => ({
  pom: dir ? `${dir}/pom.xml` : "pom.xml",
  dir,
  groupId: "org.acme",
  artifactId,
  version: "1.0",
  packaging: "pom",
  displayName: artifactId,
  parent: null,
  modules: [],
  aggregated: false,
  plugins: [],
  dependencies: [],
  profiles: [],
});

test("a new Maven module joins the parent chosen in the wizard", async ({ workbench: page }) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await page.evaluate(
    async ({ java, projects }) => {
      const root = "/dev/acme-api";
      const files: Record<string, string> = {
        [`${root}/services/pom.xml`]:
          "<project>\n  <artifactId>services</artifactId>\n  <packaging>pom</packaging>\n  <modules>\n    <module>core</module>\n  </modules>\n</project>\n",
        [`${root}/services/orders/pom.xml`]:
          "<project>\n  <modelVersion>4.0.0</modelVersion>\n  <groupId>org.acme</groupId>\n  <artifactId>orders</artifactId>\n  <version>1.0</version>\n</project>\n",
      };
      Object.assign(window, { __poms: files });
      const open = new Map<number, string>();
      const handlers = window.__ipc.handlers;
      handlers.scaffold_catalog = () => [java];
      handlers.sdk_detect = () => [];
      handlers.scaffold_requirements = () => [];
      handlers.build_model = () => ({ maven: { projects }, gradle: null });
      handlers.scaffold_create = () => `${root}/services/orders`;
      handlers.fs_read_dir = () => [{ name: "pom.xml" }, { name: "src" }];
      handlers.doc_open = (args) => {
        const path = String(args.path);
        open.set(open.size + 1, path);
        return { id: open.size, version: 1, text: files[path] };
      };
      handlers.doc_edit = (args) => {
        const path = open.get(args.doc as number)!;
        files[path] = (args.changes as { changes: { insert: string }[] }).changes[0]!.insert;
        return 2;
      };
      handlers.doc_save = () => null;
      handlers.doc_close = () => null;
      const storePath = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ storePath);
      useProject.setState({
        settings: { ...useProject.getState().settings, projectStructure: {}, languages: { java: {} } } as never,
      });
      handlers.settings_get = () => useProject.getState().settings;
      const modulePath = "/src/features/app/newModuleState.ts";
      const { showNewModule } = await import(/* @vite-ignore */ modulePath);
      showNewModule();
    },
    { java, projects: [maven("", "acme"), maven("services", "services")] },
  );

  const dialog = page.getByRole("dialog", { name: "New Module" });
  const location = dialog.getByRole("textbox", { name: "Location:" });
  const parent = dialog.getByRole("button", { name: "Parent:" });
  await dialog.getByRole("option", { name: "Java" }).click();
  await expect(parent).toHaveText("acme");
  await expect(location).toHaveValue("/dev/acme-api");

  await parent.click();
  await page.getByRole("option", { name: "services (services)" }).click();
  await expect(location).toHaveValue("/dev/acme-api/services");
  await dialog.getByRole("textbox", { name: "Name:" }).fill("orders");
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).toBeHidden();

  const poms = await page.evaluate(() => (window as unknown as { __poms: Record<string, string> }).__poms);
  const linked = await page.evaluate(() =>
    window.__ipc.calls.filter((c) => c.cmd === "settings_set").map((c) => String(c.args.key)),
  );
  expect(linked).toEqual(["projectStructure"]);
  expect(poms["/dev/acme-api/services/pom.xml"]).toContain("<module>core</module>\n    <module>orders</module>\n");
  expect(poms["/dev/acme-api/services/orders/pom.xml"]).toBe(
    "<project>\n  <modelVersion>4.0.0</modelVersion>\n  <parent>\n    <groupId>org.acme</groupId>\n    <artifactId>services</artifactId>\n    <version>1.0</version>\n  </parent>\n  <artifactId>orders</artifactId>\n</project>\n",
  );
});
