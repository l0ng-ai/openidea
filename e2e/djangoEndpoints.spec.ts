import { doubleShift, expect, stubDesktop, test } from "./fixtures";

const SOURCES = [
  { path: "/dev/acme-api/config/settings.py", text: `ROOT_URLCONF = "config.urls"\n` },
  {
    path: "/dev/acme-api/config/urls.py",
    text: `from django.urls import include, path
from . import views

urlpatterns = [
    path("", views.home),
    path("shop/", include("shop.urls")),
]
`,
  },
  {
    path: "/dev/acme-api/shop/urls.py",
    text: `from django.urls import path
from . import views

urlpatterns = [
    path("items/", views.ItemList.as_view()),
    path("items/<int:pk>/", views.item),
]
`,
  },
];

test("Django routes feed the Endpoints tool window, Search Everywhere, gutter icons and .http completion", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async (sources) => {
    const b = "/src/editor/core/backend.ts";
    const c = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ b);
    const { editorService, toolWindowService } = await import(/* @vite-ignore */ c);

    window.__ipc.handlers.python_route_sources = () => sources;
    for (const other of ["node", "spring", "php", "aspnet"]) window.__ipc.handlers[`${other}_route_sources`] = () => [];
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

    await editorService().openFile("/dev/acme-api/shop/urls.py", { focus: true });
    toolWindowService().show("endpoints", true);
  }, SOURCES);

  const endpoints = page.locator('[data-toolwindow="endpoints"]');
  await endpoints.getByText("/shop/items/{pk}/", { exact: true }).click();
  await expect(endpoints).toContainText("GET http://127.0.0.1:8000/shop/items/{{pk}}/");

  // The icons sit on the path() entries and follow the text being typed.
  const gutterIcons = page.locator('.cm-openidea-iconArea button[title="Open in HTTP Client"]');
  await expect(gutterIcons).toHaveCount(2);
  await page.evaluate(async () => {
    const api = "/src/editor/api.ts";
    const { activeEditor } = await import(/* @vite-ignore */ api);
    const view = activeEditor()!.view;
    const insertAt = view.state.doc.toString().lastIndexOf("]");
    view.dispatch({ changes: { from: insertAt, insert: '    path("cart/", views.cart),\n' } });
  });
  await expect(gutterIcons).toHaveCount(3);

  await doubleShift(page);
  const search = page.getByRole("dialog", { name: "Search Everywhere" });
  await search.getByRole("combobox").fill("/shop/items");
  await expect(search.getByRole("option", { name: /\/shop\/items\/\{pk\}\// })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.evaluate(async () => {
    const c = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ c)).editorService().openFile("/dev/acme-api/routes.http", { focus: true });
  });
  await page.locator(".cm-content").last().click();
  await page.keyboard.press("Meta+End");
  await page.keyboard.press("Control+Space");
  const popup = page.locator(".cm-tooltip-autocomplete");
  await expect(popup.getByText("/shop/items/{{pk}}/", { exact: true })).toBeVisible();
});
