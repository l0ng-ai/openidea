import { expect, test } from "@playwright/test";

test("text composed while another key is pressed reaches the shell once", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(async () => {
    const ipcPath = "/src/platform/ipc.ts";
    const sessionPath = "/src/features/terminal/session.ts";
    const platformPath = "/src/platform/platformInfo.ts";
    const { commands } = await import(ipcPath);
    const { usePlatform } = await import(platformPath);
    const { TerminalSession } = await import(sessionPath);
    usePlatform.setState({ os: "windows" });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: { transformCallback: () => 1 },
    });
    const writes: string[] = [];
    Object.assign(window, { __writes: writes });
    commands.termSpawn = async () => ({ status: "ok", data: { id: 840, title: "pwsh", pid: 1 } });
    commands.termWrite = async (_id: number, data: string) => writes.push(data);
    commands.termResize = async () => undefined;
    commands.termKill = async () => undefined;
    const container = document.createElement("div");
    container.style.cssText = "position:fixed;inset:0;z-index:99999";
    document.body.append(container);
    const session = new TerminalSession({ key: "composition", cwd: "/tmp", onChange() {}, onFocus() {} });
    session.attach(container);
    await session.start();
    const deadline = Date.now() + 5000;
    while (!session.term.textarea && Date.now() < deadline) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    session.term.focus();
  });
  const input = await page.context().newCDPSession(page);
  const compose = async (text: string, key?: string) => {
    for (let end = 1; end <= text.length; end++) {
      const part = text.slice(0, end);
      await input.send("Input.imeSetComposition", { text: part, selectionStart: end, selectionEnd: end });
    }
    if (key) await page.keyboard.press(key);
    await input.send("Input.insertText", { text });
  };
  const written = () => page.evaluate(() => (window as unknown as { __writes: string[] }).__writes.join(""));

  await compose("你好世界");
  await expect.poll(written).toBe("你好世界");
  // Voice input of an IME ends with a shortcut the IME leaves to the page.
  await compose("再说一次", "Meta");
  await expect.poll(written).toContain("再说一次");
  await compose("完");
  await expect.poll(written).toContain("完");
  expect(await written()).toBe("你好世界再说一次完");
});
