import { chromium, type FullConfig } from "@playwright/test";

/**
 * Opens the workbench once before any test. A freshly started Vite compiles the app on the first
 * page load, which on a CI runner takes longer than the first tests wait for the Project tree.
 * Local runs skip it, so they need only the browser and the page under test.
 */
export default async function warmUp(config: FullConfig) {
  if (!process.env.CI) return;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(120_000);
    await page.goto(config.projects[0]!.use.baseURL!);
    await page.getByRole("tree", { name: "Project" }).waitFor();
  } finally {
    await browser.close();
  }
}
