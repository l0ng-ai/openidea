import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpExchange, HttpScriptResult } from "@/platform/ipc";

vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  refreshHistory: vi.fn(async () => {}),
}));

const { useHttpClient } = await import("./store");
const { HttpClientView } = await import("./HttpClientView");

const exchange: HttpExchange = {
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
    contentType: "text/plain",
    redirects: [],
    body: "ok",
    size: 2,
    truncated: false,
    ttfbMs: 1,
    totalMs: 5,
  },
};

const handler: HttpScriptResult = {
  tests: [{ name: "status", passed: true, message: null }],
  logs: ["handler-log"],
  error: null,
};

function show(script: HttpScriptResult | null, preScript: HttpExchange["preScript"] = null) {
  const ex: HttpExchange = { ...exchange, script, preScript };
  useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
  render(<HttpClientView />);
}

function openTests() {
  fireEvent.click(screen.getByRole("tab", { name: /^Tests/ }));
}

describe("HTTP Tests tab", () => {
  afterEach(() => useHttpClient.setState({ history: [], exchanges: [], selected: null }));

  it("shows the Tests tab with only a pre-request script", () => {
    show(null, { logs: ["signed"] });
    openTests();
    expect(screen.getByRole("heading", { name: "Pre-request script" })).toBeTruthy();
    expect(screen.getByText("signed")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Tests" })).toBeNull();
  });

  it('an empty `< {% %}` shows the Tests tab with "No tests" and no Pre-request script section', () => {
    show(null, { logs: [] });
    expect(screen.getByRole("tab", { name: "Tests" })).toBeTruthy();
    openTests();
    expect(screen.getByText("No tests")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Pre-request script" })).toBeNull();
  });

  it("shows the Pre-request script section only when there are logs", () => {
    show(handler, { logs: [] });
    openTests();
    expect(screen.queryByRole("heading", { name: "Pre-request script" })).toBeNull();
    expect(screen.getByText("status")).toBeTruthy();
    expect(screen.queryByText("No tests")).toBeNull();
  });

  it("puts the Pre-request script section above handler results", () => {
    show(handler, { logs: ["signed"] });
    openTests();
    const heading = screen.getByRole("heading", { name: "Pre-request script" });
    const follows = (node: HTMLElement) =>
      (heading.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(follows(screen.getByText("signed"))).toBe(true);
    expect(follows(screen.getByText("status"))).toBe(true);
    expect(follows(screen.getByText("handler-log"))).toBe(true);
  });

  it("opens a history entry without preScript with no section", () => {
    const ex: HttpExchange = { ...exchange, script: handler };
    useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
    render(<HttpClientView />);
    openTests();
    expect(screen.queryByRole("heading", { name: "Pre-request script" })).toBeNull();
    expect(screen.getByText("status")).toBeTruthy();
  });
});
