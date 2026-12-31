import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { openUrl, webOpen, logFrontend, guessOs, isWebMode } = vi.hoisted(() => ({
  openUrl: vi.fn(async (_url: string) => {}),
  webOpen: vi.fn(async (_url: string, _browser: string | null) => ({ status: "ok", data: null })),
  logFrontend: vi.fn(async (_level: string, _message: string) => ({ status: "ok", data: null })),
  guessOs: vi.fn(() => "windows"),
  isWebMode: vi.fn(() => false),
}));

vi.mock("./ipc", () => ({
  isTauri: () => true,
  call: (result: unknown) => result,
  commands: { webOpen, logFrontend },
}));
vi.mock("./osInfo", () => ({ guessOs }));
vi.mock("./webBridge", () => ({ isWebMode }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import { setMachineRoute } from "./tauriCore";
import {
  URL_HANDLER_TIMEOUT_MS,
  installLinkClicks,
  matchUrlHandlerHost,
  openExternalUrl,
  registerUrlHandler,
} from "./openUrl";

describe("Linux desktop links", () => {
  beforeEach(() => {
    guessOs.mockReturnValue("linux");
    webOpen.mockClear();
    openUrl.mockClear();
  });
  afterEach(() => {
    guessOs.mockReturnValue("windows");
  });

  it("uses the host launcher for web links and leaves non-web links to the opener", async () => {
    const url = "https://example.com/a?b=1#section";
    await openExternalUrl(url);
    await openExternalUrl("mailto:a@b.co");
    expect(webOpen).toHaveBeenCalledExactlyOnceWith(url, null);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith("mailto:a@b.co");
  });

  it("does not pass disallowed schemes to either launcher on Linux", async () => {
    const urls = ["file:///tmp/example.html", "javascript:void(0)", "data:text/plain,example", "example-app:open"];
    await Promise.all(urls.map((url) => openExternalUrl(url)));
    expect(webOpen).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("leaves the Linux web client in the browser", async () => {
    isWebMode.mockReturnValueOnce(true);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      await openExternalUrl("https://example.com/");
      expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/", "_blank", "noopener");
      expect(webOpen).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it.each([
    ["Homepage-style _blank", "_blank", {}],
    ["Ctrl", "", { ctrlKey: true }],
  ])("routes a %s click before Tauri's window listener", (_name, target, modifiers) => {
    const tauriClick = vi.fn((event: MouseEvent) => {
      if (!event.defaultPrevented) void openUrl("https://example.com/docs");
    });
    window.addEventListener("click", tauriClick);
    const off = installLinkClicks();
    document.body.innerHTML = `<a href="https://example.com/docs" target="${target}"><span>Homepage</span></a>`;
    try {
      document
        .querySelector("span")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...modifiers }));
      expect(tauriClick).toHaveBeenCalledOnce();
      expect(openUrl).not.toHaveBeenCalled();
      expect(webOpen).toHaveBeenCalledExactlyOnceWith("https://example.com/docs", null);
    } finally {
      off();
      window.removeEventListener("click", tauriClick);
    }
  });
});

describe("openExternalUrl", () => {
  beforeEach(() => openUrl.mockClear());

  it.each(["https://example.com/a?b=1", "http://localhost:3000/", "mailto:a@b.co"])("opens %s", async (url) => {
    await openExternalUrl(url);
    expect(openUrl).toHaveBeenCalledWith(url);
  });

  it.each([
    "file:///C:/Windows/win.ini",
    "ms-msdt:/id x",
    "search-ms:query=x",
    "javascript:alert(1)",
    "data:text/html,x",
    "//evil.example",
    " https://example.com",
    "example.com",
    "",
  ])("refuses %j", async (url) => {
    await openExternalUrl(url);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("skips registered handlers by default (sign-in, DevTools, system links) and routes opted-in content links", async () => {
    const wildcard = vi.fn(async (_url: string, _signal: AbortSignal) => true);
    const exact = vi.fn(async (_url: string, _signal: AbortSignal) => true);
    const offWildcard = registerUrlHandler({
      id: "wildcard",
      hosts: ["*.slack.com"],
      pathPrefixes: ["/archives/", "/docs/"],
      open: wildcard,
    });
    const offExact = registerUrlHandler({
      id: "exact",
      hosts: ["app.slack.com"],
      pathPrefixes: ["/docs"],
      open: exact,
    });
    try {
      // Default calls (without `allowHandlers: true`) always go straight to the system browser.
      await openExternalUrl("https://app.slack.com/docs/E01/F01");
      expect(exact).not.toHaveBeenCalled();
      expect(wildcard).not.toHaveBeenCalled();
      expect(openUrl).toHaveBeenCalledWith("https://app.slack.com/docs/E01/F01");
      openUrl.mockClear();

      // Exact host beats wildcard host when `allowHandlers: true` is opted in.
      await openExternalUrl("https://app.slack.com/docs/E01/F01", { allowHandlers: true });
      expect(exact).toHaveBeenCalledWith("https://app.slack.com/docs/E01/F01", expect.any(AbortSignal));
      expect(wildcard).not.toHaveBeenCalled();
      expect(openUrl).not.toHaveBeenCalled();

      // Wildcard subdomain matches enterprise and workspace Slack hosts.
      await openExternalUrl("https://acme.enterprise.slack.com/archives/C01/p1700000000000100", {
        allowHandlers: true,
      });
      expect(wildcard).toHaveBeenCalledWith(
        "https://acme.enterprise.slack.com/archives/C01/p1700000000000100",
        expect.any(AbortSignal),
      );
      expect(openUrl).not.toHaveBeenCalled();

      // Non-matching path prefix bypasses handler and opens system browser.
      await openExternalUrl("https://app.slack.com/docs-other/123", { allowHandlers: true });
      expect(openUrl).toHaveBeenCalledWith("https://app.slack.com/docs-other/123");
      openUrl.mockClear();

      // Returning false (or throwing) falls through to next matching handler and then browser.
      exact.mockResolvedValueOnce(false);
      await openExternalUrl("https://app.slack.com/docs/E01/F02", { allowHandlers: true });
      expect(wildcard).toHaveBeenLastCalledWith("https://app.slack.com/docs/E01/F02", expect.any(AbortSignal));
      expect(openUrl).not.toHaveBeenCalled();

      exact.mockRejectedValueOnce(new Error("boom"));
      wildcard.mockResolvedValueOnce(false);
      await openExternalUrl("https://app.slack.com/docs/E01/F03", { allowHandlers: true });
      expect(openUrl).toHaveBeenCalledWith("https://app.slack.com/docs/E01/F03");

      // mailto: never routes to HTTP URL handlers.
      openUrl.mockClear();
      await openExternalUrl("mailto:team@slack.com", { allowHandlers: true });
      expect(openUrl).toHaveBeenCalledWith("mailto:team@slack.com");

      // Host matching rejects bare domain against leading wildcard.
      expect(matchUrlHandlerHost("*.slack.com", "slack.com")).toBe(0);
      expect(matchUrlHandlerHost("*.slack.com", "acme.slack.com")).toBeGreaterThan(0);
    } finally {
      offExact();
      offWildcard();
    }
  });

  it("uses the local opener on the phone even when Android reports Linux", async () => {
    guessOs.mockReturnValue("linux");
    setMachineRoute(() => null);
    try {
      await openExternalUrl("https://example.com/a?b=1");
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.com/a?b=1");
      expect(webOpen).not.toHaveBeenCalled();
    } finally {
      setMachineRoute(null);
      guessOs.mockReturnValue("windows");
    }
  });

  it("uses the local opener in a phone build before a desktop route is installed", async () => {
    vi.stubEnv("VITE_OPENIDEA_PHONE", "1");
    guessOs.mockReturnValue("linux");
    try {
      await openExternalUrl("mailto:a@b.co");
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("mailto:a@b.co");
      expect(webOpen).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      guessOs.mockReturnValue("windows");
    }
  });

  it("logs a launch failure instead of rejecting unhandled", async () => {
    openUrl.mockRejectedValueOnce(new Error("denied"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(openExternalUrl("https://example.com/")).resolves.toBeUndefined();
      expect(logFrontend).toHaveBeenCalledWith("error", expect.stringContaining("Could not open external URL"));
    } finally {
      logged.mockRestore();
    }
  });

  it("aborts a hanging URL handler after a short timeout and falls back to the browser", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    const second = vi.fn(async () => true);
    const offHanging = registerUrlHandler({
      id: "hanging",
      hosts: ["app.slack.com"],
      open: (_url, signal) => {
        capturedSignal = signal;
        return new Promise<boolean>(() => {
          // Never settles.
        });
      },
    });
    const offSecond = registerUrlHandler({
      id: "second",
      hosts: ["*.slack.com"],
      open: second,
    });
    try {
      const pending = openExternalUrl("https://app.slack.com/docs/E01/F99", { allowHandlers: true });
      await vi.advanceTimersByTimeAsync(URL_HANDLER_TIMEOUT_MS - 1);
      expect(openUrl).not.toHaveBeenCalled();
      expect(capturedSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(capturedSignal?.aborted).toBe(true);
      expect(second).not.toHaveBeenCalled();
      expect(openUrl).toHaveBeenCalledWith("https://app.slack.com/docs/E01/F99");
    } finally {
      offHanging();
      offSecond();
      vi.useRealTimers();
    }
  });
});

describe("middle click on a link", () => {
  beforeEach(() => openUrl.mockClear());

  const middleClick = (target: Element) => {
    const event = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };

  it("opens a web link in the browser instead of letting the webview navigate (#4992)", async () => {
    const off = installLinkClicks();
    document.body.innerHTML = '<p><a href="https://example.com/pr/1"><code>#1</code></a><a href="/local">x</a></p>';
    const event = middleClick(document.querySelector("code")!);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://example.com/pr/1"));

    // A link into the app itself is not handed to the browser, nor followed.
    expect(middleClick(document.querySelector('a[href="/local"]')!).defaultPrevented).toBe(true);
    // Right clicks and other targets are left alone.
    const right = new MouseEvent("auxclick", { button: 2, bubbles: true, cancelable: true });
    document.querySelector("code")!.dispatchEvent(right);
    expect(right.defaultPrevented).toBe(false);
    expect(middleClick(document.querySelector("p")!).defaultPrevented).toBe(false);
    off();
    expect(middleClick(document.querySelector("code")!).defaultPrevented).toBe(false);
    expect(openUrl).toHaveBeenCalledTimes(1);
  });
});

describe("click on a link", () => {
  beforeEach(() => openUrl.mockClear());

  const click = (target: Element, init: MouseEventInit = {}) => {
    const event = new MouseEvent("click", { button: 0, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };

  it("opens a web link no handler took in the browser instead of navigating the IDE away (#8492)", async () => {
    const off = installLinkClicks();
    document.body.innerHTML = `<div class="doc">
      <a id="rfc" href="https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.5">RFC 9110</a>
      <a id="top" href="https://example.com/top" target="_top">top</a>
      <a id="mail" href="mailto:a@b.co">mail</a>
      <a id="local" href="/index.html">local</a>
      <a id="anchor" href="#section">anchor</a>
      <a id="file" href="file:///etc/passwd">file</a>
      <a id="blank" href="https://example.com/new" target="_blank">new</a>
      <a id="save" href="blob:x" download="a.txt">save</a>
      <a id="handled" href="https://example.com/handled">handled</a>
    </div>`;
    const link = (id: string) => document.getElementById(id)!;

    expect(click(link("rfc")).defaultPrevented).toBe(true);
    await vi.waitFor(() =>
      expect(openUrl).toHaveBeenCalledWith("https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.5"),
    );
    expect(click(link("top")).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://example.com/top"));
    expect(click(link("mail")).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith("mailto:a@b.co"));

    // Nothing to open, and nowhere to go: the IDE's own pages and the file system.
    expect(click(link("local")).defaultPrevented).toBe(true);
    expect(click(link("file")).defaultPrevented).toBe(true);
    // An anchor on this page, a new window, a download and a right click stay with the webview.
    expect(click(link("anchor")).defaultPrevented).toBe(false);
    expect(click(link("blank")).defaultPrevented).toBe(false);
    expect(click(link("save")).defaultPrevented).toBe(false);
    expect(click(link("rfc"), { button: 2 }).defaultPrevented).toBe(false);

    // A link the page handled itself is not opened a second time.
    link("handled").addEventListener("click", (e) => e.preventDefault());
    click(link("handled"));
    off();
    expect(click(link("rfc")).defaultPrevented).toBe(false);
    expect(openUrl).toHaveBeenCalledTimes(3);
  });

  it("routes cross-origin download links and preserves browser-managed downloads", async () => {
    const off = installLinkClicks();
    document.body.innerHTML = `<a href="https://example.com/archive" download>External</a>
      <a href="/archive" download>Same origin</a>
      <a href="blob:example" download>Blob</a>
      <a href="data:text/plain,example" download>Data</a>`;
    const [external, sameOrigin, blob, data] = document.querySelectorAll("a");
    try {
      expect(click(external!).defaultPrevented).toBe(true);
      expect(click(sameOrigin!).defaultPrevented).toBe(false);
      expect(click(blob!).defaultPrevented).toBe(false);
      expect(click(data!).defaultPrevented).toBe(false);
      await vi.waitFor(() => expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.com/archive"));
    } finally {
      off();
    }
  });

  it.each([false, true])("routes an unclaimed link whose propagation stops (capture: %s)", async (capture) => {
    const off = installLinkClicks();
    document.body.innerHTML = `<main>
      <a href="https://example.com/unclaimed"><span>Unclaimed</span></a>
      <a href="https://example.com/claimed" id="claimed">Claimed</a>
    </main>`;
    const main = document.querySelector("main")!;
    main.addEventListener("click", (event) => event.stopPropagation(), { capture });
    main.addEventListener(
      "click",
      (event) => {
        if ((event.target as Element).id === "claimed") event.preventDefault();
      },
      { capture },
    );
    try {
      expect(click(main.querySelector("span")!).defaultPrevented).toBe(true);
      expect(click(main.querySelector("#claimed")!).defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.com/unclaimed"));
    } finally {
      off();
    }
  });
});
