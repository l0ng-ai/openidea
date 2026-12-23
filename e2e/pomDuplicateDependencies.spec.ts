import { expect, stubDesktop, test } from "./fixtures";

test("flags duplicate Maven dependencies in pom.xml and removes the duplicate via Alt+Enter quick fix (#10820)", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const docMod = "/src/editor/core/backend.ts";
    const contribMod = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ docMod);
    const { editorService } = await import(/* @vite-ignore */ contribMod);
    const pomPath = "/dev/acme-api/pom.xml";
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<project xmlns="http://maven.apache.org/POM/4.0.0">',
      "  <dependencies>",
      "    <dependency>",
      "      <groupId>org.projectlombok</groupId>",
      "      <artifactId>lombok</artifactId>",
      "      <version>1.18.30</version>",
      "    </dependency>",
      "    <dependency>",
      "      <groupId>org.projectlombok</groupId>",
      "      <artifactId>lombok</artifactId>",
      "      <version>1.18.34</version>",
      "    </dependency>",
      "  </dependencies>",
      "</project>",
      "",
    ].join("\n");

    const ctrlMod = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ ctrlMod);

    window.__ipc.handlers.maven_duplicate_dependencies = ({ pom }) => {
      const view = editorController()
        .manager.get(pom as string)
        ?.primarySlot()?.view;
      const text = view ? view.state.doc.toString() : (docBackend().files.get(pom as string) ?? "");
      if (!text.includes("1.18.34")) return [];
      return [
        {
          openTag: { start: { line: 3, col: 4 }, end: { line: 3, col: 16 } },
          element: { start: { line: 3, col: 4 }, end: { line: 7, col: 17 } },
          coordinate: "org.projectlombok:lombok",
          otherLines: [9],
          extraOtherLines: 0,
        },
        {
          openTag: { start: { line: 8, col: 4 }, end: { line: 8, col: 16 } },
          element: { start: { line: 8, col: 4 }, end: { line: 12, col: 17 } },
          coordinate: "org.projectlombok:lombok",
          otherLines: [4],
          extraOtherLines: 0,
        },
      ];
    };

    docBackend().files.set(pomPath, content);
    await editorService().openFile(pomPath, { focus: true });
  });

  const editor = page.locator(".cm-editor").first();
  await expect(editor).toBeVisible();
  // Both duplicate <dependency> opening tags get warning squiggles from the backend command.
  await expect(editor.locator(".cm-lintRange-warning")).toHaveCount(2);

  // Move caret inside the second duplicate <dependency> block and invoke Show Context Actions (Alt+Enter).
  await page.evaluate(async () => {
    const ctrlMod = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ ctrlMod);
    const view = editorController().manager.get("/dev/acme-api/pom.xml")?.primarySlot()?.view;
    if (!view) throw new Error("pom.xml editor not open");
    const pos = view.state.doc.toString().indexOf("1.18.34");
    view.dispatch({ selection: { anchor: pos } });
    view.focus();
  });
  await page.keyboard.press("Alt+Enter");
  const fixItem = page.getByRole("option", { name: "Remove duplicate dependency" });
  await expect(fixItem).toBeVisible();
  await fixItem.click();

  // Removing one duplicate clears both warnings and leaves only the remaining dependency.
  await expect(editor.locator(".cm-lintRange-warning")).toHaveCount(0);
  await expect(editor).not.toContainText("1.18.34");
  await expect(editor).toContainText("1.18.30");
});
