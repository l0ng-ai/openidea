import { expect, stubDesktop, testWindows as test } from "./fixtures";

test("text composed while another key is pressed reaches the shell once", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const sessionPath = "/src/features/terminal/session.ts";
    const platformPath = "/src/platform/platformInfo.ts";
    const { usePlatform } = await import(platformPath);
    const { TerminalSession } = await import(sessionPath);
    usePlatform.setState({ os: "windows" });
    window.__ipc.handlers.term_spawn = () => ({ id: 840, title: "pwsh", pid: 1 });
    window.__ipc.handlers.term_write = () => undefined;
    window.__ipc.handlers.term_resize = () => undefined;
    window.__ipc.handlers.term_kill = () => undefined;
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
  const written = () =>
    page.evaluate(() =>
      window.__ipc.calls
        .filter(({ cmd }) => cmd === "term_write")
        .map(({ args }) => args.data)
        .join(""),
    );

  await compose("你好世界");
  await expect.poll(written).toBe("你好世界");
  // Voice input of an IME ends with a shortcut the IME leaves to the page.
  await compose("再说一次", "Meta");
  await expect.poll(written).toContain("再说一次");
  await compose("完");
  await expect.poll(written).toContain("完");
  expect(await written()).toBe("你好世界再说一次完");

  // Doubao emits VK_NONAME before it revises the transcript. The final text need not share a prefix.
  await input.send("Input.imeSetComposition", { text: "Openai.", selectionStart: 7, selectionEnd: 7 });
  await page.evaluate(() => {
    const textarea = document.querySelector(".openidea-terminal-host")!.shadowRoot!.querySelector("textarea")!;
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        composed: true,
        key: "Unidentified",
        keyCode: 252,
        isComposing: true,
      }),
    );
  });
  await input.send("Input.insertText", { text: "OpenAI" });
  await expect.poll(written).toBe("你好世界再说一次完OpenAI");

  // No polling between commits: Enter may beat xterm's deferred selection update.
  await compose("再说一次", "Meta");
  await compose("完");
  await page.keyboard.press("Enter");
  await expect.poll(written).toBe("你好世界再说一次完OpenAI再说一次完\r");
});
