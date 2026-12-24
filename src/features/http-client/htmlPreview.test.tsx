import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, type HttpExchange } from "@/platform/ipc";
import { notifications, provideNotificationService } from "@/workbench/contributions";

const env = vi.hoisted(() => ({ tauri: true, web: false, phone: false }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => env.tauri,
}));
vi.mock("@/platform/webBridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/webBridge")>()),
  isWebMode: () => env.web,
}));
vi.mock("@/platform/tauriCore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/tauriCore")>()),
  hasMachineRoute: () => env.phone,
}));
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  refreshHistory: vi.fn(async () => {}),
}));

const { previewDocument } = await import("./htmlPreview");
const { useHttpClient } = await import("./store");
const { HttpClientView } = await import("./HttpClientView");

const PAGE =
  '<!DOCTYPE html><html class="dark"><body><script>go()</script><p>Undefined variable $user</p></body></html>';

function show(contentType: string | null, body: string | null, truncated = false) {
  const ex: HttpExchange = {
    entry: {
      id: "e1",
      timeMs: 0,
      name: null,
      method: "GET",
      url: "http://x/",
      status: 500,
      totalMs: 5,
      file: null,
      error: null,
    },
    request: { name: null, method: "GET", url: "http://x/", headers: [], body: null },
    response: {
      status: 500,
      statusText: "Internal Server Error",
      version: "HTTP/1.1",
      headers: [],
      contentType,
      redirects: [],
      body,
      size: body?.length ?? 0,
      truncated,
      ttfbMs: 1,
      totalMs: 5,
    },
  };
  useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
  render(<HttpClientView />);
}

const button = (name: string | RegExp) => screen.queryByRole("button", { name });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const frame = () => screen.getByTitle("Response preview");

beforeEach(() => Object.assign(env, { tauri: true, web: false, phone: false }));
afterEach(() => {
  useHttpClient.setState({ history: [], exchanges: [], selected: null });
  vi.restoreAllMocks();
});

describe("HTML response preview", () => {
  it("shows the page in a frame without scripts and goes back to the source", () => {
    show("text/html; charset=utf-8", PAGE);
    expect(screen.queryByTitle("Response preview")).toBeNull();
    click("Preview");
    expect(frame().getAttribute("sandbox")).toBe("");
    expect(frame().getAttribute("srcdoc")).toBe(previewDocument(PAGE));
    expect(screen.queryByLabelText("Response body")).toBeNull();
    click("Preview");
    expect(screen.queryByTitle("Response preview")).toBeNull();
    expect(screen.getByLabelText("Response body").textContent).toContain("Undefined variable $user");
  });

  it("says that the page was cut off", () => {
    show("text/html", PAGE, true);
    click("Preview");
    expect(screen.getByText(/… truncated/)).not.toBeNull();
  });

  it("puts Find and Show Raw away while the page is shown", () => {
    show("text/html", PAGE);
    click("Preview");
    expect(button(/^Find/)).toBeNull();
    expect(button("Show Raw")).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "Preview" }), { key: "f", metaKey: true, ctrlKey: true });
    click("Preview");
    expect(button(/^Find/)!.getAttribute("aria-pressed")).toBe("false");
    expect(button("Show Raw")).not.toBeNull();
  });

  it.each([
    ["application/json", '{"html":"<!doctype html>"}'],
    ["application/xml", "<a><b/></a>"],
    ["text/plain", "hello"],
    ["text/html", null],
  ])("offers neither for %s %s", (type, body) => {
    show(type, body);
    expect(button("Preview")).toBeNull();
    expect(button("Open in Browser")).toBeNull();
  });
});

describe("previewDocument", () => {
  const parse = (html: string) => new DOMParser().parseFromString(previewDocument(html), "text/html");

  it("puts the policy first and keeps the page", () => {
    // Laravel writes the error in a comment before the doctype.
    const doc = parse(`<!-- ErrorException: boom -->\n${PAGE}`);
    expect(doc.head.firstElementChild!.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(doc.documentElement.className).toBe("dark");
    expect(doc.querySelector("p")!.textContent).toBe("Undefined variable $user");
  });

  it("keeps the doctype as sent", () => {
    expect(previewDocument(PAGE)).toMatch(/^<!doctype html>/i);
    const legacy = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN"><p>x</p>';
    expect(parse(legacy).doctype!.publicId).toBe("-//W3C//DTD HTML 4.01 Transitional//EN");
    // Output before the doctype puts a browser in quirks mode, and so does a missing one.
    expect(parse(`<pre>1</pre>${PAGE}`).doctype).toBeNull();
    expect(parse("<pre class=sf-dump>1</pre>").doctype).toBeNull();
  });

  it("leaves no link that opens in the frame or connects ahead", () => {
    const doc = parse(
      '<link rel="preconnect" href="https://cdn.example"><a target="_self" href="/a">a</a><map><area target="_top" href="/b"></map>',
    );
    expect(doc.querySelectorAll("link, a[target], area[target]")).toHaveLength(0);
    expect(doc.querySelector("base")!.target).toBe("_blank");
    expect(doc.querySelector("a")!.getAttribute("href")).toBe("/a");
  });
});

describe("Open in Browser", () => {
  it("opens the body as received", () => {
    const open = vi.spyOn(commands, "webOpenHtml").mockResolvedValue({ status: "ok", data: null });
    show("text/html", PAGE);
    click("Open in Browser");
    expect(open).toHaveBeenCalledExactlyOnceWith(PAGE);
  });

  it("reports a failure", async () => {
    const previous = notifications();
    const notify = vi.fn();
    provideNotificationService({ notify });
    vi.spyOn(commands, "webOpenHtml").mockRejectedValue(new Error("no browser"));
    show("text/html", PAGE);
    click("Open in Browser");
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ level: "error", title: "Cannot open the browser", body: "no browser" }),
      ),
    );
    provideNotificationService(previous);
  });

  it.each([{ tauri: false }, { web: true }, { phone: true }])("is left out where it can't work: %o", (where) => {
    Object.assign(env, where);
    show("text/html", PAGE);
    expect(button("Preview")).not.toBeNull();
    expect(button("Open in Browser")).toBeNull();
  });
});
