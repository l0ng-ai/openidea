import { expect, test } from "./fixtures";

test("the completion popup at a prompt works from the keyboard and leaves focus in the terminal", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const [layoutPath, storePath, ipcPath] = [
      "/src/workbench/toolwindows/store.ts",
      "/src/features/terminal/store.ts",
      "/src/platform/ipc.ts",
    ];
    const layout = await import(layoutPath);
    layout.showToolWindow("terminal", true);
    const { activeSession } = await import(storePath);
    const { commands } = await import(ipcPath);
    commands.termCompletions = async () => ({
      status: "ok",
      data: [
        { name: "src", kind: "directory", description: null },
        { name: "setup.py", kind: "file", description: "Setup" },
      ],
    });
    commands.termHistory = async (source: string, line: string) => ({ status: "ok", data: [`${line}rc # ${source}`] });
    while (!activeSession()?.term.textarea) await new Promise((resolve) => requestAnimationFrame(resolve));
    const session = activeSession();
    // A shell that echoes what it gets.
    session.input = (data: string) => session.term.write(data);
    await new Promise<void>((resolve) =>
      session.term.write("\x1b]133;OpenIDEA;History;zsh;/h\x07\r\n$ \x1b]133;B\x07", resolve),
    );
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const input = terminal.locator(".xterm-helper-textarea");
  await input.focus();
  const options = page.getByRole("listbox", { name: "Completions" }).getByRole("option");

  await page.keyboard.type("cd ");
  await page.keyboard.type("s");
  await expect(options).toHaveText(["src/", "setup.pySetup"]);
  await expect(input).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(options).toHaveCount(0);
  await expect(input).toBeFocused();

  await page.keyboard.press("Control+Space");
  await expect(options).toHaveText(["src/", "setup.pySetup", "cd src # zsh;/h"]);
  await page.keyboard.press("Enter");
  await expect(options).toHaveCount(0);
  await expect(terminal.locator(".xterm-rows")).toContainText("$ cd src/");
});
