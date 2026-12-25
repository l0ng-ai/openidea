import { expect, stubDesktop, test } from "./fixtures";

const REQUEST_TEXT = ["### Live events", "GET https://example.test/events", "Accept: text/event-stream", ""].join("\n");

const REQUEST_BLOCKS = [
  {
    index: 0,
    name: "Live events",
    method: "GET",
    url: "https://example.test/events",
    line: 1,
    startLine: 0,
    endLine: 3,
    kind: "request",
  },
];

for (const theme of ["light", "dark"] as const) {
  test(`streams SSE chunks live and keeps received data when stopped (${theme})`, async ({ workbench: page }) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ text, blocks, mode }) => {
        document.documentElement.dataset.theme = mode;
        const b = "/src/editor/core/backend.ts";
        const c = "/src/workbench/contributions.ts";
        const { docBackend } = await import(/* @vite-ignore */ b);
        const { editorService } = await import(/* @vite-ignore */ c);

        let resolveRun: ((value: unknown) => void) | null = null;
        let streamChannel: unknown = null;
        let accumulated = "";

        const controls = {
          emitHead: () => {
            window.__ipc.send(streamChannel, {
              type: "head",
              request: {
                name: "Live events",
                method: "GET",
                url: "https://example.test/events",
                headers: [["Accept", "text/event-stream"]],
                body: null,
              },
              status: 200,
              statusText: "OK",
              version: "HTTP/1.1",
              headers: [
                ["content-type", "text/event-stream; charset=utf-8"],
                ["cache-control", "no-cache"],
              ],
              contentType: "text/event-stream; charset=utf-8",
              redirects: [],
              ttfbMs: 14,
              binary: false,
            });
          },
          emitChunk: (chunk: string, elapsedMs: number) => {
            accumulated += chunk;
            window.__ipc.send(streamChannel, {
              type: "chunk",
              text: chunk,
              size: new TextEncoder().encode(accumulated).length,
              truncated: false,
              elapsedMs,
            });
          },
          cancelled: false,
        };
        (window as unknown as { __httpStreamTest: typeof controls }).__httpStreamTest = controls;

        window.__ipc.handlers.http_requests = () => blocks;
        window.__ipc.handlers.http_environment_sources = () => [];
        window.__ipc.handlers.http_history = () => [];
        window.__ipc.handlers.http_execute_stream = ({ onEvent }) => {
          streamChannel = onEvent;
          return new Promise((resolve) => {
            resolveRun = resolve;
          });
        };
        window.__ipc.handlers.cancel_request = () => {
          controls.cancelled = true;
          resolveRun?.({
            entry: {
              id: "stream-1",
              timeMs: Date.now(),
              name: "Live events",
              method: "GET",
              url: "https://example.test/events",
              status: 200,
              totalMs: 120,
              file: "/data/scratches/stream.http",
              error: null,
            },
            request: {
              name: "Live events",
              method: "GET",
              url: "https://example.test/events",
              headers: [["Accept", "text/event-stream"]],
              body: null,
            },
            response: {
              status: 200,
              statusText: "OK",
              version: "HTTP/1.1",
              headers: [
                ["content-type", "text/event-stream; charset=utf-8"],
                ["cache-control", "no-cache"],
              ],
              contentType: "text/event-stream; charset=utf-8",
              redirects: [],
              body: accumulated,
              size: new TextEncoder().encode(accumulated).length,
              truncated: false,
              stopped: true,
              ttfbMs: 14,
              totalMs: 120,
            },
          });
          return null;
        };

        docBackend().files.set("/data/scratches/stream.http", text);
        await editorService().openFile("/data/scratches/stream.http", { focus: true });
      },
      { text: REQUEST_TEXT, blocks: REQUEST_BLOCKS, mode: theme },
    );

    const panel = page.getByRole("tabpanel", { name: "stream.http" });
    await expect(panel.locator(".cm-editor")).toBeVisible();
    await panel.locator(".cm-openidea-gutter-http button[title=\"Run 'Live events'\"]").click();

    // Pending state before headers arrive.
    const responsePane = page.getByTestId("http-response");
    await expect(responsePane).toContainText("Sending request #1…");

    // Headers arrive -> switches immediately to live streaming view.
    await page.evaluate(() =>
      (window as unknown as { __httpStreamTest: { emitHead: () => void } }).__httpStreamTest.emitHead(),
    );
    await expect(responsePane.getByText("Streaming", { exact: true })).toBeVisible();
    await expect(responsePane.getByText("200 OK")).toBeVisible();

    // Incremental SSE chunks appear live.
    await page.evaluate(() =>
      (
        window as unknown as { __httpStreamTest: { emitChunk: (s: string, ms: number) => void } }
      ).__httpStreamTest.emitChunk('event: message\ndata: {"token":"Hello"}\n\n', 40),
    );
    const body = responsePane.getByLabel("Response body", { exact: true });
    await expect(body).toContainText('data: {"token":"Hello"}');

    await page.evaluate(() =>
      (
        window as unknown as { __httpStreamTest: { emitChunk: (s: string, ms: number) => void } }
      ).__httpStreamTest.emitChunk('event: message\ndata: {"token":" world"}\n\n', 95),
    );
    await expect(body).toContainText('data: {"token":" world"}');

    // Stop Request cancels and keeps the partial response visible with the Stopped badge.
    await responsePane.getByRole("button", { name: "Stop Request" }).click();
    await expect(responsePane.getByText("Stopped", { exact: true })).toBeVisible();
    await expect(body).toContainText('data: {"token":" world"}');
    await expect(body).toContainText("… stopped (");
  });
}
