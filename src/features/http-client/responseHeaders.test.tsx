import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpExchange } from "@/platform/ipc";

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
    headers: [
      ["content-type", "application/json"],
      ["set-cookie", "a=1"],
      ["set-cookie", "b=2"],
    ],
    contentType: "application/json",
    redirects: [],
    body: '{"ok":true}',
    size: 11,
    truncated: false,
    ttfbMs: 1,
    totalMs: 5,
  },
};

describe("HTTP response headers", () => {
  afterEach(() => useHttpClient.setState({ history: [], exchanges: [], selected: null }));

  it("keeps the headers table and adds a collapsed raw headers view", () => {
    useHttpClient.setState({ history: [exchange.entry], exchanges: [exchange], selected: "e1" });
    render(<HttpClientView />);

    fireEvent.click(screen.getByRole("tab", { name: "Headers (3)" }));

    expect(screen.getByRole("columnheader", { name: "content-type" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader", { name: "set-cookie" })).toHaveLength(2);

    const summary = screen.getByText("Raw headers");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);

    expect(screen.getByLabelText("Raw response headers").textContent).toBe(
      "content-type: application/json\nset-cookie: a=1\nset-cookie: b=2",
    );

    fireEvent.click(summary);
    expect(details.open).toBe(true);
  });
});
