import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const ORDERS = [
  "@host = https://api.example.com",
  "",
  "### List orders",
  "GET {{host}}/orders",
  "",
  "### Create order",
  "POST {{host}}/orders",
  "Content-Type: application/json",
  "",
  '{ "sku": "A-1" }',
  "",
].join("\n");

const block = (index: number, name: string, method: string, line: number, endLine: number) => ({
  index,
  name,
  method,
  url: "{{host}}/orders",
  line,
  startLine: line,
  endLine,
  kind: "request",
});

test("F6 in a request file moves the request at the caret to a file typed in the dialog", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ text, blocks }) => {
      const b = "/src/editor/core/backend.ts";
      const c = "/src/workbench/contributions.ts";
      const { docBackend } = await import(/* @vite-ignore */ b);
      const { editorService } = await import(/* @vite-ignore */ c);
      window.__ipc.handlers.http_requests = ({ text: asked }) => (asked === text ? blocks : []);
      window.__ipc.handlers.find_files = ({ query }) =>
        query === ".http"
          ? [{ path: "/dev/acme-api/http/users.http", relPath: "http/users.http", score: 1, indices: [] }]
          : [];
      window.__ipc.handlers.doc_open = () => {
        throw { kind: "notFound", message: "no such file", detail: null };
      };
      window.__ipc.handlers.apply_workspace_edit = () => null;
      docBackend().files.set("/dev/acme-api/http/orders.http", text);
      await editorService().openFile("/dev/acme-api/http/orders.http", { focus: true });
    },
    { text: ORDERS, blocks: [block(0, "List orders", "GET", 3, 3), block(1, "Create order", "POST", 6, 9)] },
  );
  const panel = page.getByRole("tabpanel", { name: "orders.http" });
  await panel.getByText("Content-Type").click();
  await page.keyboard.press("F6");

  const dialog = page.getByRole("dialog", { name: "Move HTTP Requests" });
  await expect(dialog.getByRole("checkbox", { name: "Create order" })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "List orders" })).not.toBeChecked();
  const destination = dialog.getByRole("combobox");
  await expect(destination).toBeFocused();
  await expect(dialog.getByRole("button", { name: "Refactor" })).toBeDisabled();

  // The project's other request files are offered.
  await page.keyboard.press("ArrowDown");
  await page.getByRole("option", { name: "http/users.http" }).click();
  await expect(destination).toHaveValue("http/users.http");

  await destination.fill("http/new.http");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(panel.locator(".cm-content")).toBeFocused();
  const created = "/dev/acme-api/http/new.http";
  expect(await ipcCalls(page, "apply_workspace_edit")).toEqual([
    {
      edit: {
        files: [
          { kind: "create", path: created, overwrite: false },
          {
            kind: "edit",
            path: created,
            edits: [
              {
                range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
                new_text: [
                  "@host = https://api.example.com",
                  "",
                  "### Create order",
                  "POST {{host}}/orders",
                  "Content-Type: application/json",
                  "",
                  '{ "sku": "A-1" }',
                  "",
                ].join("\n"),
              },
            ],
          },
          {
            kind: "edit",
            path: "/dev/acme-api/http/orders.http",
            edits: [{ range: { start: { line: 4, col: 0 }, end: { line: 10, col: 0 } }, new_text: "" }],
          },
        ],
      },
    },
  ]);
});
