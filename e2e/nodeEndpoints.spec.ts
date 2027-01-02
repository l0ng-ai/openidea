import { doubleShift, expect, stubDesktop, test } from "./fixtures";

const SOURCES = [
  {
    path: "/dev/acme-api/src/app.ts",
    text: `import express from "express";
import usersRouter from "./routes/users";

const app = express();
app.get("/health", healthCheck);
app.use("/api/v1", usersRouter);
`,
  },
  {
    path: "/dev/acme-api/src/routes/users.ts",
    text: `import { Router } from "express";

const router = Router();
router.get("/users", listUsers);
router.get("/users/:id", getUser);

export default router;
`,
  },
  {
    path: "/dev/acme-api/src/server.ts",
    text: `import Fastify from "fastify";
const fastify = Fastify();
fastify.register(async (app) => {
  app.get("/metrics", getMetrics);
}, { prefix: "/internal" });
`,
  },
  {
    path: "/dev/acme-api/src/orders.controller.ts",
    text: `import { Controller, Get, Param } from "@nestjs/common";

@Controller("orders")
export class OrdersController {
  @Get(":id")
  findOne(@Param("id") id: string) {
    return { id };
  }
}
`,
  },
  {
    path: "/dev/acme-api/src/koa.ts",
    text: `import Router from "@koa/router";
const router = new Router({ prefix: "/billing" });
router.get("/invoices/:id", getInvoice);
`,
  },
  {
    path: "/dev/acme-api/src/edge.ts",
    text: `import { Hono } from "hono";
const app = new Hono().basePath("/edge");
app.get("/ping", ping);
`,
  },
];

test("Node.js routes feed Endpoints tool window, Search Everywhere, gutter icons and .http completion", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async (sources) => {
    const b = "/src/editor/core/backend.ts";
    const c = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ b);
    const { editorService, toolWindowService } = await import(/* @vite-ignore */ c);

    window.__ipc.handlers.node_route_sources = () => sources;
    window.__ipc.handlers.spring_route_sources = () => [];
    window.__ipc.handlers.python_route_sources = () => [];
    window.__ipc.handlers.php_route_sources = () => [];
    window.__ipc.handlers.aspnet_route_sources = () => [];
    window.__ipc.handlers.fs_read_text = ({ path }) => {
      const hit = sources.find((s) => s.path === path);
      if (hit) return hit.text;
      throw { kind: "notFound", message: String(path) };
    };
    window.__ipc.handlers.fs_read_texts = ({ paths }) =>
      (paths as string[]).map((p) => sources.find((s) => s.path === p)?.text ?? null);
    window.__ipc.handlers.find_files_named = () => [];

    for (const s of sources) docBackend().files.set(s.path, s.text);
    docBackend().files.set("/dev/acme-api/routes.http", "GET {{host}}/");

    await editorService().openFile("/dev/acme-api/src/routes/users.ts", { focus: true });
    toolWindowService().show("endpoints", true);
  }, SOURCES);

  // 1. Endpoints tool window lists all 5 frameworks with mounted prefixes.
  const endpoints = page.locator('[data-toolwindow="endpoints"]');
  await expect(endpoints.getByText("/api/v1/users/{id}", { exact: true })).toBeVisible();
  await expect(endpoints.getByText("/internal/metrics", { exact: true })).toBeVisible();
  await expect(endpoints.getByText("/orders/{id}", { exact: true })).toBeVisible();
  await expect(endpoints.getByText("/billing/invoices/{id}", { exact: true })).toBeVisible();
  await expect(endpoints.getByText("/edge/ping", { exact: true })).toBeVisible();

  // Selecting an Express mounted route shows the generated HTTP Client request with localhost:3000.
  await endpoints.getByText("/api/v1/users/{id}", { exact: true }).click();
  await expect(endpoints).toContainText("GET http://localhost:3000/api/v1/users/{{id}}");

  // 2. Editor shows "Open in HTTP Client" gutter icons on route declarations and follows live edits.
  const gutterIcons = page.locator('.cm-openidea-iconArea button[title="Open in HTTP Client"]');
  await expect(gutterIcons).toHaveCount(2);

  await page.evaluate(async () => {
    const api = "/src/editor/api.ts";
    const { activeEditor } = await import(/* @vite-ignore */ api);
    const view = activeEditor()!.view;
    const text = view.state.doc.toString();
    const insertAt = text.indexOf("export default router;");
    view.dispatch({ changes: { from: insertAt, insert: 'router.delete("/users/:id", deleteUser);\n' } });
  });
  await expect(gutterIcons).toHaveCount(3);

  // 3. Search Everywhere finds mounted Node.js routes and jumps to the declaration.
  await doubleShift(page);
  const search = page.getByRole("dialog", { name: "Search Everywhere" });
  await search.getByRole("combobox").fill("/orders");
  await expect(search.getByRole("option", { name: /\/orders\/\{id\}/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // 4. `.http` URL completion suggests routes from all 5 frameworks.
  await page.evaluate(async () => {
    const c = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ c)).editorService().openFile("/dev/acme-api/routes.http", { focus: true });
  });
  const content = page.locator(".cm-content").last();
  await content.click();
  await page.keyboard.press("Meta+End");
  await page.keyboard.press("Control+Space");
  const popup = page.locator(".cm-tooltip-autocomplete");
  await expect(popup.getByText("/api/v1/users/{{id}}", { exact: true })).toBeVisible();
  await expect(popup.getByText("/internal/metrics", { exact: true })).toBeVisible();
  await expect(popup.getByText("/orders/{{id}}", { exact: true })).toBeVisible();
  await expect(popup.getByText("/billing/invoices/{{id}}", { exact: true })).toBeVisible();
  await expect(popup.getByText("/edge/ping", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
});
