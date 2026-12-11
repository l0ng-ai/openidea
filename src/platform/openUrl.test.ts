import { beforeEach, describe, expect, it, vi } from "vitest";

const openUrl = vi.fn(async (_url: string) => {});

vi.mock("./ipc", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import { installLinkClicks, openExternalUrl } from "./openUrl";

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
