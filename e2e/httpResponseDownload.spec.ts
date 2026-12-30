import { expect, stubDesktop, test } from "./fixtures";

const REQUEST_TEXT = ["### Download report", "GET https://example.test/files/report.pdf", ""].join("\n");
const REQUEST_BLOCKS = [
  {
    index: 0,
    name: "Download report",
    method: "GET",
    url: "https://example.test/files/report.pdf",
    line: 1,
    startLine: 0,
    endLine: 2,
    kind: "request",
  },
];

for (const theme of ["light", "dark"] as const) {
  test(`shows binary download controls and saved-to link (${theme})`, async ({ workbench: page }) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ text, blocks, mode }) => {
        document.documentElement.dataset.theme = mode;
        const b = "/src/editor/core/backend.ts";
        const c = "/src/workbench/contributions.ts";
        const { docBackend } = await import(/* @vite-ignore */ b);
        const { editorService } = await import(/* @vite-ignore */ c);

        const state = { savedCalls: [] as Array<{ id: string; target: string }> };
        (window as unknown as { __httpDownloadTest: typeof state }).__httpDownloadTest = state;

        window.__ipc.handlers.http_requests = () => blocks;
        window.__ipc.handlers.http_environment_sources = () => [];
        window.__ipc.handlers.http_history = () => [];
        window.__ipc.handlers.http_execute_stream = ({ path }) => ({
          entry: {
            id: "dl-1",
            timeMs: Date.now(),
            name: "Download report",
            method: "GET",
            url: "https://example.test/files/report.pdf",
            status: 200,
            totalMs: 42,
            file: path,
            error: null,
          },
          request: {
            name: "Download report",
            method: "GET",
            url: "https://example.test/files/report.pdf",
            headers: [],
            body: null,
          },
          response: {
            status: 200,
            statusText: "OK",
            version: "HTTP/1.1",
            headers: [
              ["content-type", "application/pdf"],
              ["content-disposition", 'attachment; filename="quarterly-report.pdf"'],
            ],
            contentType: "application/pdf",
            redirects: [],
            body: null,
            size: 184_320,
            truncated: false,
            savedTo: "/data/scratches/downloads/quarterly-report.pdf",
            rawBodySaved: true,
            ttfbMs: 12,
            totalMs: 42,
          },
        });
        window.__ipc.handlers.http_save_response = ({ id, target }) => {
          state.savedCalls.push({ id: String(id), target: String(target) });
          return 184_320;
        };

        docBackend().files.set("/data/scratches/download.http", text);
        await editorService().openFile("/data/scratches/download.http", { focus: true });
      },
      { text: REQUEST_TEXT, blocks: REQUEST_BLOCKS, mode: theme },
    );

    const panel = page.getByRole("tabpanel", { name: "download.http" });
    await expect(panel.locator(".cm-editor")).toBeVisible();
    await panel.locator(".cm-openidea-gutter-http button[title=\"Run 'Download report'\"]").click();

    const responsePane = page.getByTestId("http-response");
    await expect(responsePane.getByText("Binary response")).toBeVisible();
    await expect(responsePane.getByText("quarterly-report.pdf · application/pdf, 180.0 KB")).toBeVisible();
    await expect(responsePane.getByText("Saved to")).toBeVisible();
    await expect(
      responsePane.getByRole("button", { name: "/data/scratches/downloads/quarterly-report.pdf" }),
    ).toBeVisible();
    await expect(responsePane.getByRole("button", { name: "Save Response…" })).toHaveCount(2);
  });
}
