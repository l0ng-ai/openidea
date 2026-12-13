import { expect, test } from "./fixtures";

test("a shorter wide-glyph label fits an aligned large Select", async ({ workbench: page }) => {
  const wide = "项目分支命名测试环境切换示例";
  await page.evaluate(async (label) => {
    const reactPath = "/node_modules/.vite/deps/react.js";
    const domPath = "/node_modules/.vite/deps/react-dom_client.js";
    const selectPath = "/src/ui/Select.tsx";
    const react = await import(reactPath);
    const dom = await import(domPath);
    const { createElement } = react.default ?? react;
    const { createRoot } = dom.default ?? dom;
    const { Select } = await import(selectPath);
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:300px;top:80px;z-index:1000";
    document.body.append(host);
    const detail = "refs/heads/feature/heading";
    const options = Array.from({ length: 64 }, (_, i) => ({
      value: String(i),
      label: `iiiiiiiiiiiiiiiiiiii${i}`,
      detail,
    }));
    options.push({ value: "wide", label, detail });
    createRoot(host).render(
      createElement(Select, {
        "aria-label": "Select branch",
        alignDetails: true,
        searchable: true,
        value: "0",
        options,
        onChange: () => {},
      }),
    );
  }, wide);

  await page.getByRole("button", { name: "Select branch" }).click();
  const search = page.getByPlaceholder("Search…");
  await search.fill(wide);
  const label = page.getByRole("option").getByText(wide, { exact: true });
  await expect(label).toBeVisible();
  await expect.poll(() => label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

for (const [id, key, name] of [
  ["languages.node", "languages.node.interpreter", "Node interpreter"],
  ["languages.java", "languages.java.jdk", "Project JDK"],
  ["languages.php", "languages.php.interpreter", "PHP interpreter"],
]) {
  test(`${name} dropdown keeps long custom paths inside the viewport`, async ({ workbench: page }) => {
    await page.keyboard.press("Meta+,");
    await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
    const value = "/project/" + "long-path/".repeat(30) + "runtime";
    await page.evaluate(
      async ({ id, key, value }) => {
        const path = "/src/features/settings/model/staging.ts";
        const { selectPage, stage } = await import(/* @vite-ignore */ path);
        stage(id, "project", key, value);
        selectPage(id);
      },
      { id, key, value },
    );
    const combo = page.getByRole("button", { name, exact: true });
    for (const width of [1000, 640, 520]) {
      await page.setViewportSize({ width, height: 760 });
      await combo.click();
      const list = page.getByRole("listbox", { name, exact: true });
      await expect(list).toBeVisible();
      await expect
        .poll(() =>
          list.evaluate((list) => {
            const popup = list.closest("[data-popup]")!;
            const r = popup.getBoundingClientRect();
            return r.left >= 0 && r.right <= innerWidth && list.scrollWidth <= list.clientWidth + 1;
          }),
        )
        .toBe(true);
      const option = list.getByRole("option").filter({ hasText: value });
      await expect(option).toBeVisible();
      await expect(option.locator("[title]").first()).toHaveAttribute("title", value);
      await option.click();
      await expect(list).toHaveCount(0);
      await expect(combo).toHaveText(value);
    }
  });
}
