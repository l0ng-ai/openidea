import type { Locator, Page } from "@playwright/test";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

const COLUMNS = ["id", "user_id", "created_at"] as const;

/** Seeds a PostgreSQL data source whose `users` table's columns are already loaded and shown. */
async function openDatabaseTree(page: Page) {
  await stubDesktop(page);
  await page.evaluate(
    async (columns) => {
      // Literal specifiers would be unresolved for knip; the e2e specs pass paths as variables.
      const storePath = "/src/features/database/store.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      const { useDatabase } = await import(storePath);
      const { toolWindowService } = await import(contributionsPath);
      Object.assign(window.__ipc.handlers, {
        db_connect: () => null,
        db_connected: () => ["fixture"],
        db_disconnect: () => null,
        db_server_version: () => 150000,
      });
      useDatabase.setState({
        loaded: true,
        foldersLoaded: true,
        sources: [{ id: "fixture", name: "Fixture server", driver: "postgres", options: { singleDatabase: true } }],
        connected: new Set(["fixture"]),
        schemas: { fixture: { status: "ok", value: ["public"] } },
        tables: { "fixture\u0000public": { status: "ok", value: [{ name: "users", kind: "table" }] } },
        details: {
          "fixture\u0000public\u0000users": {
            status: "ok",
            value: {
              columns: columns.map((name) => ({
                name,
                dataType: "int4",
                nullable: false,
                default: null,
                primaryKey: name === "id",
              })),
              indexes: [],
              foreignKeys: [],
              triggers: [],
            },
          },
        },
        treeExpanded: new Set([
          "fixture",
          "fixture/public",
          "fixture/public/tables",
          "fixture/public/tables/users",
          "fixture/public/tables/users/columns",
        ]),
      });
      toolWindowService().show("database", true);
    },
    [...COLUMNS],
  );
  return page.locator('section[aria-label="Database"]').getByRole("tree", { name: "Data sources" });
}

/** The document text and the caret/drop positions of the only open editor, before a drop. */
async function snapshot(page: Page, drop: { x: number; y: number }) {
  return page.evaluate(async ({ x, y }) => {
    const apiPath = "/src/editor/api.ts";
    const { useEditorRegistry } = await import(apiPath);
    const view = [...useEditorRegistry.getState().editors][0].view;
    return {
      doc: view.state.doc.toString(),
      at: view.posAtCoords({ x, y }),
      // The dynamic import is typed `any` (variable specifier), so the range is annotated.
      ranges: view.state.selection.ranges.map((r: { from: number; to: number }) => [r.from, r.to] as [number, number]),
    };
  }, drop);
}

async function documentText(page: Page) {
  return page.evaluate(async () => {
    const apiPath = "/src/editor/api.ts";
    const { useEditorRegistry } = await import(apiPath);
    return [...useEditorRegistry.getState().editors][0].view.state.doc.toString();
  });
}

/** Pointer-drags `source` (a tree row) to the client point `target`. */
async function dragTo(page: Page, source: Locator, target: { x: number; y: number }) {
  const box = (await source.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, { steps: 8 });
  await page.mouse.up();
}

/** The document with `spots`' insertions applied, as the editor computes it. */
function compose(doc: string, spots: { from: number; to: number; insert: string }[]): string {
  let out = "";
  let last = 0;
  for (const spot of [...spots].sort((a, b) => a.from - b.from)) {
    out += doc.slice(last, spot.from) + spot.insert;
    last = spot.to;
  }
  return out + doc.slice(last);
}

test("a dropped column lands at the drop position of the single caret", async ({ workbench: page }) => {
  const tree = await openDatabaseTree(page);
  const editor = await openFromTree(page, "build.gradle.kts");
  const content = editor.locator(".cm-content");
  await content.click();
  const box = (await content.boundingBox())!;
  const drop = { x: box.x + 30, y: box.y + 6 };
  const before = await snapshot(page, drop);
  const row = (await tree.getByText("user_id", { exact: true }).boundingBox())!;
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2);
  await page.mouse.down();
  await page.mouse.move(drop.x, drop.y, { steps: 4 });
  // While the drag hovers the editor, the insertion caret marks where the text will land, and
  // the editor's own caret stays visible although the tree row press blurred it.
  await expect(page.locator(".cm-cursor").first()).toBeVisible();
  await expect(page.locator("[data-drop-cursor]")).toBeVisible();
  await page.mouse.up();
  await expect(page.locator("[data-drop-cursor]")).toHaveCount(0);
  expect(before.at).not.toBeNull();
  const at = before.at;
  expect(await documentText(page)).toBe(before.doc.slice(0, at) + "user_id" + before.doc.slice(at));
});

test("several carets take one column each and the excess goes to the drop position", async ({ workbench: page }) => {
  const tree = await openDatabaseTree(page);
  const editor = await openFromTree(page, "build.gradle.kts");
  const content = editor.locator(".cm-content");
  await content.click({ position: { x: 20, y: 5 } });
  await page.keyboard.down("Alt");
  await page.keyboard.down("Shift");
  await content.click({ position: { x: 30, y: 24 } });
  await page.keyboard.up("Shift");
  await page.keyboard.up("Alt");
  const rows = COLUMNS.map((name) => tree.getByText(name, { exact: true }));
  await rows[0]!.click();
  await rows[1]!.click({ modifiers: ["Meta"] });
  await rows[2]!.click({ modifiers: ["Meta"] });
  const box = (await content.boundingBox())!;
  const drop = { x: box.x + 40, y: box.y + 43 };
  const before = await snapshot(page, drop);
  expect(before.ranges).toHaveLength(2);
  const [first, second] = before.ranges;
  await dragTo(page, rows[2]!, drop);
  const spots = [
    { from: first![0], to: first![1], insert: COLUMNS[0] },
    { from: second![0], to: second![1], insert: COLUMNS[1] },
    { from: before.at ?? 0, to: before.at ?? 0, insert: COLUMNS[2] },
  ];
  expect(await documentText(page)).toBe(compose(before.doc, spots));
});
