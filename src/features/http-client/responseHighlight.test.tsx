import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpExchange } from "@/platform/ipc";

vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  refreshHistory: vi.fn(async () => {}),
}));

const { bodyKind, prettyBody } = await import("./format");
const { useHttpClient } = await import("./store");
const { HttpClientView } = await import("./HttpClientView");

function exchange(contentType: string | null, body: string | null): HttpExchange {
  return {
    entry: {
      id: "e1",
      timeMs: 0,
      name: null,
      method: "GET",
      url: "http://x/api",
      status: 200,
      totalMs: 5,
      file: null,
      error: null,
    },
    request: { name: null, method: "GET", url: "http://x/api", headers: [], body: null },
    response: {
      status: 200,
      statusText: "OK",
      version: "HTTP/1.1",
      headers: [],
      contentType,
      redirects: [],
      body,
      size: body?.length ?? 0,
      truncated: false,
      ttfbMs: 1,
      totalMs: 5,
    },
  };
}

function show(ex: HttpExchange) {
  Element.prototype.scrollIntoView ??= () => {};
  useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
  render(<HttpClientView />);
  return screen.getByLabelText("Response body");
}

const coloured = (el: HTMLElement) => el.querySelectorAll("span[class*='tok-']").length;

describe("HTTP response highlighting", () => {
  afterEach(() => useHttpClient.setState({ history: [], exchanges: [], selected: null }));

  it.each([
    ["application/json; charset=utf-8", '{"a":"b","n":1}'],
    ["application/problem+json", '{"a":"b","n":1}'],
    ["image/svg+xml", '<svg a="b"><g/></svg>'],
    ["text/html", '<!doctype html><html><body class="x">hi</body></html>'],
  ])("colours %s and keeps the text intact", async (type, text) => {
    const body = show(exchange(type, text));
    await waitFor(() => expect(coloured(body)).toBeGreaterThan(0));
    expect(body.textContent).toBe(prettyBody(bodyKind(type, text), text));
    expect(body.innerHTML).not.toContain("<g/>");
  });

  it("leaves Show Raw uncoloured", async () => {
    const body = show(exchange("application/json", '{"a":1}'));
    await waitFor(() => expect(coloured(body)).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "Show Raw" }));
    expect(coloured(screen.getByLabelText("Response body"))).toBe(0);
    expect(screen.getByLabelText("Response body").textContent).toBe('{"a":1}');
  });

  it("colours what parses of invalid JSON and keeps the text as received", async () => {
    const broken = '{"a": 1, oops "b": [}';
    const body = show(exchange("application/json", broken));
    await waitFor(() => expect(coloured(body)).toBeGreaterThan(0));
    expect(body.textContent).toBe(broken);
  });

  it("does not colour text/plain", async () => {
    const body = show(exchange("text/plain", "hello"));
    await new Promise((r) => setTimeout(r, 50));
    expect(coloured(body)).toBe(0);
    expect(body.textContent).toBe("hello");
  });

  it("does not colour a body past the size cap", async () => {
    const big = JSON.stringify({ k: "x".repeat(300_000) });
    const body = show(exchange("application/json", big));
    await new Promise((r) => setTimeout(r, 50));
    expect(coloured(body)).toBe(0);
  });

  it("marks find matches over the colours without changing the text", async () => {
    const body = show(exchange("application/json", '{"name":"beta","other":"beta"}'));
    await waitFor(() => expect(coloured(body)).toBeGreaterThan(0));
    const text = body.textContent;
    fireEvent.click(screen.getByRole("button", { name: /^Find/ }));
    act(() => {
      fireEvent.change(screen.getByLabelText("Find in response", { selector: "input" }), { target: { value: "beta" } });
    });
    expect([...body.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["beta", "beta"]);
    expect(body.querySelectorAll("mark[data-find-current]")).toHaveLength(1);
    expect(coloured(body)).toBeGreaterThan(0);
    expect(body.textContent).toBe(text);
  });
});
