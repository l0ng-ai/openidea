import { expect, test } from "@playwright/test";

/** macOS 12's system WebKit doesn't know color-mix(): the same styles with a function no engine knows. */
test("a primary button keeps its background on hover without color-mix()", async ({ page }) => {
  await page.route(/\.css(\?|$)/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replaceAll("color-mix(", "no-color-mix(") });
  });
  await page.goto("/");
  await page.evaluate(async () => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const styles = (await load("/src/ui/Button.module.css")).default as Record<string, string>;
    const button = document.createElement("button");
    button.className = `${styles.button} ${styles.primary}`;
    button.textContent = "OK";
    button.id = "probe";
    button.style.cssText = "position:fixed;top:40%;left:40%;z-index:99999;transition:none";
    document.body.append(button);
  });
  const button = page.locator("#probe");
  const background = () => button.evaluate((el) => getComputedStyle(el).backgroundColor);
  for (const theme of ["dark", "light", "dark-hc"]) {
    await page.evaluate((name) => document.documentElement.setAttribute("data-theme", name), theme);
    await page.mouse.move(0, 0);
    await expect.poll(background).not.toBe("rgba(0, 0, 0, 0)");
    const rest = await background();
    await button.hover();
    await expect(button).toHaveCSS("background-color", rest);
  }
});
