import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const KOTLIN = "/dev/acme-api/src/main/kotlin/com/acme/orders";

/** Editor tabs placed left and grouped by module, with `model` and `service` as modules of acme-api. */
async function groupByModule(page: Page) {
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const rootsModule = "/src/platform/projectRoots.ts";
    const schemaModule = "/src/features/settings/model/schema.ts";
    const [{ useProject }, { useProjectRoots }, { DEFAULT_SETTINGS }] = await Promise.all([
      import(/* @vite-ignore */ projectModule),
      import(/* @vite-ignore */ rootsModule),
      import(/* @vite-ignore */ schemaModule),
    ]);
    const kotlin = "src/main/kotlin/com/acme/orders";
    useProjectRoots.setState({
      root: useProject.getState().project.root,
      attached: [],
      detected: ["model", "service"].map((m) => ({
        path: `${kotlin}/${m}`,
        kind: "source",
        detectedFrom: `${kotlin}/${m}/build.gradle.kts`,
      })),
    });
    const base = useProject.getState().settings ?? DEFAULT_SETTINGS;
    useProject.setState({
      settings: {
        ...base,
        editor: { ...base.editor, tabs: { ...base.editor.tabs, placement: "left", groupByModule: true } },
      },
    });
  });
}

async function open(page: Page, ...paths: string[]) {
  await page.evaluate(async (paths) => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const [{ docBackend }, { editorService }] = await Promise.all([
      import(/* @vite-ignore */ backendPath),
      import(/* @vite-ignore */ contributionsPath),
    ]);
    for (const path of paths) {
      if (!docBackend().files.has(path)) docBackend().files.set(path, "");
      await editorService().openFile(path);
    }
  }, paths);
}

test("vertical editor tabs grouped by module list each module's tabs under its name", async ({ workbench: page }) => {
  await groupByModule(page);
  await open(
    page,
    `${KOTLIN}/model/Order.kt`,
    "/dev/acme-api/README.md",
    "/tmp/notes.txt",
    `${KOTLIN}/service/OrderService.kt`,
    `${KOTLIN}/model/OrderStatus.kt`,
  );

  const strip = page.getByRole("tablist", { name: "Editor tabs" });
  await expect(strip.getByRole("tab")).toHaveText([
    /^Order\.kt/,
    /^OrderStatus\.kt/,
    /^README\.md/,
    /^OrderService\.kt/,
    /^notes\.txt/,
  ]);
  const headers = strip.locator("[class*='_groupHeader_']");
  await expect(headers).toHaveText(["model", "acme-api", "service", "Other"]);
  // Each header sits between the group before it and its own first tab.
  const [readme, header, service] = await Promise.all([
    strip.getByRole("tab", { name: /^README\.md/ }).boundingBox(),
    headers.nth(2).boundingBox(),
    strip.getByRole("tab", { name: /^OrderService\.kt/ }).boundingBox(),
  ]);
  expect(header!.y).toBeGreaterThanOrEqual(readme!.y + readme!.height);
  expect(service!.y).toBeGreaterThanOrEqual(header!.y + header!.height);
  // The tabs of a module carry its colour; the others none.
  await expect(strip.locator("[class*='_stripe_']")).toHaveCount(4);
});
