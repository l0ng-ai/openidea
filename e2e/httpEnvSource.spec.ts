import { expect, stubDesktop, test } from "./fixtures";

const REQUEST_TEXT = ["### List orders", "GET https://{{host}}/orders", "Authorization: Bearer {{token}}", ""].join(
  "\n",
);

const REQUEST_BLOCKS = [
  {
    index: 0,
    name: "List orders",
    method: "GET",
    url: "https://{{host}}/orders",
    line: 1,
    startLine: 0,
    endLine: 3,
    kind: "request",
  },
];

const SOURCES = [
  {
    dir: "/data/scratches/requests/orders",
    label: "requests/orders/http-client.env.json",
    environments: ["dev", "orders-local"],
    error: null,
  },
  {
    dir: "/data/scratches/requests",
    label: "requests/http-client.env.json",
    environments: ["dev", "shared-prod"],
    error: null,
  },
];

test("environment file selector appears only with multiple sources and drives Run, Run All and Copy as cURL per file", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ text, blocks, sources }) => {
      const b = "/src/editor/core/backend.ts";
      const c = "/src/workbench/contributions.ts";
      const { docBackend } = await import(/* @vite-ignore */ b);
      const { editorService } = await import(/* @vite-ignore */ c);

      const state = {
        execCalls: [] as Array<{ path: string | null; env: string | null; envDir: string | null }>,
        curlCalls: [] as Array<{ path: string | null; env: string | null; envDir: string | null }>,
      };
      (window as unknown as { __httpEnvTest: typeof state }).__httpEnvTest = state;

      window.__ipc.handlers.http_requests = () => blocks;
      window.__ipc.handlers.http_environment_sources = ({ path }) => {
        if (path === "/data/scratches/single/one.http") return [sources[1]];
        return sources;
      };
      window.__ipc.handlers.http_execute_stream = ({ path, env, envDir }) => {
        state.execCalls.push({
          path: (path as string | null) ?? null,
          env: (env as string | null) ?? null,
          envDir: (envDir as string | null) ?? null,
        });
        return {
          entry: {
            id: `ex-${state.execCalls.length}`,
            timeMs: Date.now(),
            name: "List orders",
            method: "GET",
            url: "https://example.invalid/orders",
            status: 200,
            totalMs: 5,
            file: path,
            error: null,
          },
          request: {
            name: "List orders",
            method: "GET",
            url: "https://example.invalid/orders",
            headers: [],
            body: null,
          },
          response: {
            status: 200,
            statusText: "OK",
            version: "HTTP/1.1",
            headers: [],
            contentType: "text/plain",
            redirects: [],
            body: "ok",
            size: 2,
            truncated: false,
            ttfbMs: 2,
            totalMs: 5,
          },
        };
      };
      window.__ipc.handlers.http_curl = ({ path, env, envDir }) => {
        state.curlCalls.push({
          path: (path as string | null) ?? null,
          env: (env as string | null) ?? null,
          envDir: (envDir as string | null) ?? null,
        });
        return "curl https://shared.invalid/orders";
      };

      docBackend().files.set("/data/scratches/single/one.http", text);
      docBackend().files.set("/data/scratches/requests/orders/list.http", text);
      docBackend().files.set("/data/scratches/requests/orders/other.http", text);

      await editorService().openFile("/data/scratches/single/one.http", { focus: true });
    },
    { text: REQUEST_TEXT, blocks: REQUEST_BLOCKS, sources: SOURCES },
  );

  // 1. Single source: file selector stays hidden.
  const singlePanel = page.getByRole("tabpanel", { name: "one.http" });
  await expect(singlePanel.locator(".cm-editor")).toBeVisible();
  await expect(singlePanel.getByRole("button", { name: "Environment", exact: true })).toBeVisible();
  await expect(singlePanel.getByRole("button", { name: "Environment file", exact: true })).toHaveCount(0);

  // 2. Multiple sources: file selector appears with the nearest source as default.
  await page.evaluate(async () => {
    const c = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ c);
    await editorService().openFile("/data/scratches/requests/orders/list.http", { focus: true });
  });

  const listPanel = page.getByRole("tabpanel", { name: "list.http" });
  const fileSelect = listPanel.getByRole("button", { name: "Environment file", exact: true });
  const envSelect = listPanel.getByRole("button", { name: "Environment", exact: true });
  await expect(fileSelect).toBeVisible();
  await expect(fileSelect).toContainText("requests/orders/http-client.env.json");

  // Default run sends envDir = null (default source).
  await envSelect.click();
  await page.getByRole("option", { name: "orders-local", exact: true }).click();
  await expect(envSelect).toContainText("orders-local");
  await listPanel.locator(".cm-openidea-gutter-http button[title=\"Run 'List orders'\"]").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __httpEnvTest: { execCalls: unknown[] } }).__httpEnvTest.execCalls),
    )
    .toEqual([{ path: "/data/scratches/requests/orders/list.http", env: "orders-local", envDir: null }]);

  // Switch file via keyboard (ArrowDown + Enter) to the parent source `requests/http-client.env.json`.
  await fileSelect.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(fileSelect).toContainText("requests/http-client.env.json");
  // `orders-local` is not in the parent source, so the Environment dropdown resets to No Environment.
  await expect(envSelect).toContainText("No Environment");

  // Environment list now reflects the selected source only.
  await envSelect.click();
  await expect(page.getByRole("option", { name: "shared-prod", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "orders-local", exact: true })).toHaveCount(0);
  await page.getByRole("option", { name: "dev", exact: true }).click();
  await expect(envSelect).toContainText("dev");

  // Run, Run All, and Copy as cURL all pass the selected source directory.
  await listPanel.locator(".cm-openidea-gutter-http button[title=\"Run 'List orders'\"]").click();
  await listPanel.getByRole("button", { name: /Run All Requests in File/ }).click();
  await listPanel.getByRole("button", { name: /Convert to cURL and Copy/ }).click();

  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __httpEnvTest: { execCalls: unknown[] } }).__httpEnvTest.execCalls),
    )
    .toEqual([
      { path: "/data/scratches/requests/orders/list.http", env: "orders-local", envDir: null },
      { path: "/data/scratches/requests/orders/list.http", env: "dev", envDir: "/data/scratches/requests" },
      { path: "/data/scratches/requests/orders/list.http", env: "dev", envDir: "/data/scratches/requests" },
    ]);
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __httpEnvTest: { curlCalls: unknown[] } }).__httpEnvTest.curlCalls),
    )
    .toEqual([{ path: "/data/scratches/requests/orders/list.http", env: "dev", envDir: "/data/scratches/requests" }]);

  // 3. Explicit selection is remembered per request file: a sibling file keeps its own default.
  await page.evaluate(async () => {
    const c = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ c);
    await editorService().openFile("/data/scratches/requests/orders/other.http", { focus: true });
  });
  const otherPanel = page.getByRole("tabpanel", { name: "other.http" });
  await expect(otherPanel.getByRole("button", { name: "Environment file", exact: true })).toContainText(
    "requests/orders/http-client.env.json",
  );

  // Switching back to list.http keeps its remembered selection.
  await page.evaluate(async () => {
    const c = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ c);
    await editorService().openFile("/data/scratches/requests/orders/list.http", { focus: true });
  });
  await expect(fileSelect).toContainText("requests/http-client.env.json");

  // 4. Creating a second env file on disk reloads sources live in an already-open single-source editor.
  await page.evaluate(async (sources) => {
    const c = "/src/workbench/contributions.ts";
    const ipc = "/src/platform/ipc.ts";
    const { editorService } = await import(/* @vite-ignore */ c);
    const { emitLocalIdeEvent } = await import(/* @vite-ignore */ ipc);
    await editorService().openFile("/data/scratches/single/one.http", { focus: true });
    window.__ipc.handlers.http_environment_sources = () => sources;
    emitLocalIdeEvent({
      type: "fsChanged",
      created: ["/data/scratches/single/http-client.env.json"],
      modified: [],
      removed: [],
    });
  }, SOURCES);
  await expect(singlePanel.getByRole("button", { name: "Environment file", exact: true })).toBeVisible();
});
