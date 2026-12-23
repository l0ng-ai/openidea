import { expect, stubDesktop, test } from "./fixtures";

const SOURCES = [
  {
    path: "/dev/acme-api/cmd/api/main.go",
    text: `package main

import (
	"github.com/gin-gonic/gin"

	"example.com/acme/internal/users"
)

func main() {
	r := gin.Default()
	r.GET("/health", health)
	users.Register(r.Group("/api/v1"))
	r.Run()
}
`,
  },
  {
    path: "/dev/acme-api/internal/users/routes.go",
    text: `package users

import "github.com/gin-gonic/gin"

func Register(api *gin.RouterGroup) {
	api.GET("/users", list)
	api.GET("/users/:id", get)
}
`,
  },
];

test("Go routes feed the Endpoints tool window, gutter icons and .http completion under their group's prefix", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async (sources) => {
    const b = "/src/editor/core/backend.ts";
    const c = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ b);
    const { editorService, toolWindowService } = await import(/* @vite-ignore */ c);

    window.__ipc.handlers.go_route_sources = () => sources;
    for (const other of ["spring", "python", "php", "aspnet", "node"])
      window.__ipc.handlers[`${other}_route_sources`] = () => [];
    window.__ipc.handlers.find_files_named = () => [];

    for (const s of sources) docBackend().files.set(s.path, s.text);
    docBackend().files.set("/dev/acme-api/routes.http", "GET {{host}}/");

    await editorService().openFile("/dev/acme-api/internal/users/routes.go", { focus: true });
    toolWindowService().show("endpoints", true);
  }, SOURCES);

  const endpoints = page.locator('[data-toolwindow="endpoints"]');
  await expect(endpoints.getByText("/health", { exact: true })).toBeVisible();
  await endpoints.getByText("/api/v1/users/{id}", { exact: true }).click();
  await expect(endpoints).toContainText("GET http://localhost:8080/api/v1/users/{{id}}");

  const gutterIcons = page.locator('.cm-openidea-iconArea button[title="Open in HTTP Client"]');
  await expect(gutterIcons).toHaveCount(2);
  await page.evaluate(async () => {
    const api = "/src/editor/api.ts";
    const { activeEditor } = await import(/* @vite-ignore */ api);
    const view = activeEditor()!.view;
    const at = view.state.doc.toString().lastIndexOf("}");
    view.dispatch({ changes: { from: at, insert: '\tapi.DELETE("/users/:id", remove)\n' } });
  });
  await expect(gutterIcons).toHaveCount(3);

  await page.evaluate(async () => {
    const c = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ c)).editorService().openFile("/dev/acme-api/routes.http", { focus: true });
  });
  await page.locator(".cm-content").last().click();
  await page.keyboard.press("Meta+End");
  await page.keyboard.press("Control+Space");
  const popup = page.locator(".cm-tooltip-autocomplete");
  await expect(popup.getByText("/api/v1/users/{{id}}", { exact: true })).toBeVisible();
});
