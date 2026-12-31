import { expect, test } from "./fixtures";

test("Git console opens web links across ANSI runs without changing the log text", async ({ workbench: page }) => {
  const repo = "https://git.example.com/team/project.git";
  const review = "https://git.example.com/team/project/-/merge_requests/42?tab=diff#note";
  const output = [
    "remote: View merge request for feature/demo:",
    "remote: " + review,
    "To " + repo,
    "From http://localhost:8080/team/project",
    "warning: redirecting to (" + repo + ").",
    "file:///tmp/log ssh://git.example.com/team/project javascript:alert(1) https://[invalid",
  ];
  const opened: string[] = [];
  await page.exposeFunction("recordConsoleUrl", (url: string) => opened.push(url));
  await page.evaluate(async (lines) => {
    const store = "/src/features/vcs/store.ts";
    const context = "/src/platform/context.ts";
    const actions = "/src/platform/actions.ts";
    const ops = "/src/features/vcs/ops.ts";
    const root = "/dev/acme-api";
    const { useVcs } = await import(/* @vite-ignore */ store);
    useVcs.setState({ available: true, root, repo: root, roots: [root] });
    (await import(/* @vite-ignore */ context)).setContext("vcsAvailable", true);
    const { logConsole, clearConsole } = await import(/* @vite-ignore */ ops);
    clearConsole();
    logConsole("out", lines.join("\n").replace("/merge_requests", "\x1b[32m/merge_requests\x1b[0m"));
    window.open = (url) => {
      void (window as typeof window & { recordConsoleUrl(url: string): Promise<void> }).recordConsoleUrl(String(url));
      return null;
    };
    await (await import(/* @vite-ignore */ actions)).executeAction("vcs.showConsole");
  }, output);
  const log = page.getByRole("log", { name: "Git console" });
  await expect(log).toBeVisible();
  const links = log.getByRole("link");
  await expect(links).toHaveText([review, repo, "http://localhost:8080/team/project", repo]);
  expect(await log.innerText()).toBe(output.join("\n"));
  await links.first().click();
  await links.nth(1).press("Enter");
  await expect.poll(() => opened).toEqual([review, repo]);
});
