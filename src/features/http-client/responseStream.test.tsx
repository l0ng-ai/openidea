import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpExchange, RequestId } from "@/platform/ipc";

const cancelRunning = vi.hoisted(() => vi.fn());

const openExternalUrl = vi.hoisted(() => vi.fn());
vi.mock("@/platform/openUrl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/openUrl")>()),
  openExternalUrl,
}));
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  cancelRunning,
  refreshHistory: vi.fn(async () => {}),
}));

const { useHttpClient } = await import("./store");
const { HttpClientView } = await import("./HttpClientView");

function makeExchange(overrides: Partial<HttpExchange> = {}): HttpExchange {
  return {
    entry: {
      id: "e1",
      timeMs: 0,
      name: "Events",
      method: "GET",
      url: "http://127.0.0.1/events",
      status: 200,
      totalMs: 12,
      file: null,
      error: null,
    },
    request: { name: "Events", method: "GET", url: "http://127.0.0.1/events", headers: [], body: null },
    response: {
      status: 200,
      statusText: "OK",
      version: "HTTP/1.1",
      headers: [["content-type", "text/event-stream"]],
      contentType: "text/event-stream",
      redirects: [],
      body: "data: one\n\n",
      size: 11,
      truncated: false,
      stopped: false,
      ttfbMs: 5,
      totalMs: 12,
    },
    ...overrides,
  };
}

describe("HTTP streaming responses view", () => {
  afterEach(() => {
    cancelRunning.mockClear();
    useHttpClient.setState({ history: [], exchanges: [], selected: null, running: null, viewingLive: false });
  });

  it("renders streamed headers and body chunks live and allows stopping or peeking at history", () => {
    const past = makeExchange({
      entry: {
        id: "past",
        timeMs: 0,
        name: "Past",
        method: "GET",
        url: "http://127.0.0.1/past",
        status: 200,
        totalMs: 4,
        file: null,
        error: null,
      },
      request: { name: "Past", method: "GET", url: "http://127.0.0.1/past", headers: [], body: null },
      response: {
        status: 200,
        statusText: "OK",
        version: "HTTP/1.1",
        headers: [["content-type", "text/plain"]],
        contentType: "text/plain",
        redirects: [],
        body: "past body",
        size: 9,
        truncated: false,
        stopped: false,
        ttfbMs: 1,
        totalMs: 4,
      },
    });
    const live = makeExchange({
      entry: {
        id: "live-1",
        timeMs: 0,
        name: "Events",
        method: "GET",
        url: "http://127.0.0.1/events",
        status: 200,
        totalMs: 5,
        file: null,
        error: null,
      },
    });

    useHttpClient.setState({
      history: [past.entry],
      exchanges: [past],
      selected: "past",
      running: { path: null, index: 0, request: 1 as RequestId, method: "GET", url: "http://127.0.0.1/events", live },
      viewingLive: true,
    });
    render(<HttpClientView />);

    expect(screen.getByText("Streaming")).toBeTruthy();
    expect(screen.getByLabelText("Response body").textContent).toBe("data: one\n\n");

    // Incremental chunk update appears immediately.
    act(() => {
      useHttpClient.setState((s) => ({
        running: s.running
          ? {
              ...s.running,
              live: {
                ...live,
                response: { ...live.response!, body: "data: one\n\ndata: two\n\n", size: 22 },
              },
            }
          : null,
      }));
    });
    expect(screen.getByLabelText("Response body").textContent).toBe("data: one\n\ndata: two\n\n");

    // Stop Request button is reachable right inside the streaming exchange tabs toolbar.
    fireEvent.click(screen.getByRole("button", { name: "Stop Request" }));
    expect(cancelRunning).toHaveBeenCalledTimes(1);

    // Clicking a past history item inspects it, and clicking the live row returns to the stream.
    fireEvent.click(screen.getByRole("button", { name: /Past/ }));
    expect(screen.getByLabelText("Response body").textContent).toBe("past body");
    fireEvent.click(screen.getByRole("button", { name: /Events/ }));
    expect(screen.getByLabelText("Response body").textContent).toBe("data: one\n\ndata: two\n\n");
  });

  it("shows live byte progress for binary streams", () => {
    const live = makeExchange({
      response: {
        status: 200,
        statusText: "OK",
        version: "HTTP/1.1",
        headers: [["content-type", "application/octet-stream"]],
        contentType: "application/octet-stream",
        redirects: [],
        body: null,
        size: 2048,
        truncated: false,
        stopped: false,
        ttfbMs: 3,
        totalMs: 10,
      },
    });
    useHttpClient.setState({
      running: { path: null, index: 0, request: 2 as RequestId, live },
      viewingLive: true,
    });
    render(<HttpClientView />);

    expect(screen.getByText("Receiving binary response")).toBeTruthy();
    expect(screen.getByText(/application\/octet-stream, 2\.0 KB/)).toBeTruthy();
  });

  it("shows Stopped badge and footer on a stopped streaming response", () => {
    const stopped = makeExchange({
      response: {
        status: 200,
        statusText: "OK",
        version: "HTTP/1.1",
        headers: [["content-type", "text/event-stream"]],
        contentType: "text/event-stream",
        redirects: [],
        body: "data: partial\n\n",
        size: 15,
        truncated: false,
        stopped: true,
        ttfbMs: 5,
        totalMs: 250,
      },
    });
    useHttpClient.setState({ history: [stopped.entry], exchanges: [stopped], selected: stopped.entry.id });
    render(<HttpClientView />);

    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(screen.getByLabelText("Response body").textContent).toContain("… stopped (15 B received)");
  });

  it("shows more than 256 MB when the history cap stopped the read", () => {
    const capped = makeExchange({
      response: {
        status: 200,
        statusText: "OK",
        version: "HTTP/1.1",
        headers: [["content-type", "text/plain"]],
        contentType: "text/plain",
        redirects: [],
        body: "start",
        size: 256 * 1024 * 1024 + 1,
        sizeAtLeast: true,
        truncated: true,
        stopped: false,
        ttfbMs: 5,
        totalMs: 250,
      },
    });
    useHttpClient.setState({ history: [capped.entry], exchanges: [capped], selected: capped.entry.id });
    render(<HttpClientView />);

    expect(screen.getByText("more than 256 MB")).toBeTruthy();
    expect(screen.getByLabelText("Response body").textContent).toContain("… truncated (more than 256 MB received)");
  });

  it("shows partial body alongside the error when a stream fails mid-body", () => {
    const partial = makeExchange({
      entry: {
        id: "err1",
        timeMs: 0,
        name: "Events",
        method: "GET",
        url: "http://127.0.0.1/events",
        status: 200,
        totalMs: 300,
        file: null,
        error: "no data from the server for 200ms (@timeout)",
      },
      response: {
        status: 200,
        statusText: "OK",
        version: "HTTP/1.1",
        headers: [["content-type", "text/plain"]],
        contentType: "text/plain",
        redirects: [],
        body: "first chunk",
        size: 11,
        truncated: false,
        stopped: false,
        ttfbMs: 5,
        totalMs: 300,
      },
    });
    useHttpClient.setState({ history: [partial.entry], exchanges: [partial], selected: partial.entry.id });
    render(<HttpClientView />);

    expect(screen.getByText("Incomplete")).toBeTruthy();
    const bodyText = screen.getByLabelText("Response body").textContent ?? "";
    expect(bodyText).toContain("first chunk");
    expect(bodyText).toContain("no data from the server for 200ms (@timeout)");
  });

  it("shows that the request waits for a sign-in and opens its page again", () => {
    const running = { path: null, index: 0, request: 1 as RequestId, method: "GET", url: "{{host}}/me" };
    useHttpClient.setState({ running, viewingLive: true });
    render(<HttpClientView />);
    expect(screen.queryByRole("button", { name: "Open Page Again" })).toBeNull();

    act(() => useHttpClient.setState({ running: { ...running, signInUrl: "https://a.test/authorize" } }));
    // In the history and in the response pane.
    expect(screen.getAllByText("Waiting for sign-in in the browser…")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Open Page Again" }));
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith("https://a.test/authorize");
    fireEvent.click(screen.getByRole("button", { name: "Stop Request" }));
    expect(cancelRunning).toHaveBeenCalledOnce();
  });
});
