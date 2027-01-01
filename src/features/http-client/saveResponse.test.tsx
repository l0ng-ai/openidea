import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpExchange } from "@/platform/ipc";
import { getAction, registerAction } from "@/platform/actions";
import { ContextMenuHost, hideContextMenu, useContextMenuStore } from "@/ui";

const chooseSavePath = vi.hoisted(() => vi.fn(async () => "/tmp/report.pdf" as string | null));
const httpSaveResponse = vi.hoisted(() => vi.fn(async () => ({ status: "ok" as const, data: 42 })));
const openFile = vi.hoisted(() => vi.fn(async () => {}));
const notify = vi.hoisted(() => vi.fn());
const status = vi.hoisted(() => vi.fn());

vi.mock("@/platform/choosePath", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/choosePath")>()),
  chooseSavePath,
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, httpSaveResponse } };
});
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openFile }),
  notifications: () => ({ notify }),
  showStatusInfo: status,
}));
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  refreshHistory: vi.fn(async () => {}),
}));

const { useHttpClient } = await import("./store");
const { dispositionFilename, SAVE_RESPONSE_BODY, saveResponseBodyAction, suggestedFilename } =
  await import("./saveResponse");
const { HttpClientView } = await import("./HttpClientView");

function makeExchange(
  overrides: Partial<NonNullable<HttpExchange["response"]>> = {},
  url = "https://example.test/api/download",
): HttpExchange {
  return {
    entry: {
      id: "e1",
      timeMs: 0,
      name: null,
      method: "GET",
      url,
      status: 200,
      totalMs: 5,
      file: null,
      error: null,
    },
    request: { name: null, method: "GET", url, headers: [], body: null },
    response: {
      status: 200,
      statusText: "OK",
      version: "HTTP/1.1",
      headers: [],
      contentType: "application/pdf",
      redirects: [],
      body: null,
      size: 2048,
      truncated: false,
      rawBodySaved: true,
      ttfbMs: 1,
      totalMs: 5,
      ...overrides,
    },
  };
}

let disposeAction: (() => void) | undefined;

beforeEach(() => {
  disposeAction = registerAction(saveResponseBodyAction);
});

afterEach(() => {
  disposeAction?.();
  disposeAction = undefined;
  hideContextMenu();
  chooseSavePath.mockReset();
  chooseSavePath.mockResolvedValue("/tmp/report.pdf");
  httpSaveResponse.mockReset();
  httpSaveResponse.mockResolvedValue({ status: "ok", data: 42 });
  openFile.mockClear();
  notify.mockClear();
  status.mockClear();
  useHttpClient.setState({ history: [], exchanges: [], selected: null });
});

describe("suggestedFilename", () => {
  it("extracts RFC 5987 UTF-8 and quoted filenames from Content-Disposition and strips path traversal", () => {
    expect(dispositionFilename([["Content-Disposition", "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf"]])).toBe(
      "报告.pdf",
    );
    expect(dispositionFilename([["content-disposition", 'attachment; filename="../../evil.zip"']])).toBe("evil.zip");
    expect(dispositionFilename([["content-disposition", 'attachment; filename=".."']])).toBeNull();
  });

  it("decodes the declared Latin-1 bytes in an extended filename", () => {
    const header = "attachment; filename=cafe.pdf; filename*=ISO-8859-1'fr'caf%E9%20du%20jour.pdf";
    expect(dispositionFilename([["Content-Disposition", header]])).toBe("café du jour.pdf");
  });

  it("falls back to URL filename and then Content-Type extension", () => {
    expect(suggestedFilename("https://example.test/files/archive.tar.gz?token=1", [], "application/octet-stream")).toBe(
      "archive.tar.gz",
    );
    expect(suggestedFilename("https://example.test/export", [], "application/pdf")).toBe("response.pdf");
    expect(suggestedFilename("https://example.test/export", [], "application/problem+json; charset=utf-8")).toBe(
      "response.json",
    );
    expect(suggestedFilename("https://example.test/export", [], "application/octet-stream")).toBe("response.bin");
  });
});

describe("Save Response…", () => {
  it("registers as a parameterised action enabled only when exchange metadata is present", () => {
    const action = getAction(SAVE_RESPONSE_BODY);
    expect(action).toMatchObject({
      id: "http.saveResponseBody",
      title: "Save Response…",
      icon: "download",
      hidden: true,
    });
    expect(action!.enabled!({ ctx: {}, arg: { id: "e1", url: "https://x/a", headers: [] } })).toBe(true);
    expect(action!.enabled!({ ctx: {}, arg: undefined })).toBe(false);
  });

  it("saves a binary response from the empty-state button using the Content-Disposition filename", async () => {
    const ex = makeExchange({
      headers: [["content-disposition", 'attachment; filename="invoice.pdf"']],
      contentType: "application/pdf",
      body: null,
      rawBodySaved: true,
    });
    useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
    render(<HttpClientView />);

    expect(screen.getByText(/invoice\.pdf · application\/pdf, 2\.0 KB/)).toBeTruthy();
    // Both the toolbar icon button and the binary empty-state button trigger Save Response….
    const buttons = screen.getAllByRole("button", { name: "Save Response…" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);

    await waitFor(() =>
      expect(chooseSavePath).toHaveBeenCalledWith({ title: "Save Response", defaultPath: "invoice.pdf" }),
    );
    await waitFor(() => expect(httpSaveResponse).toHaveBeenCalledWith("e1", "/tmp/report.pdf"));
    expect(status).toHaveBeenLastCalledWith("Saved response to /tmp/report.pdf");
  });

  it("disables saving for legacy binary entries with no saved raw bytes", () => {
    const ex = makeExchange({ body: null, rawBodySaved: false, savedTo: null });
    useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
    render(<HttpClientView />);

    expect(screen.getByRole("button", { name: "Save Response…" })).toBeDisabled();
  });

  it("shows a clickable Saved to bar when a >> / >>! redirect saved the response", () => {
    const ex = makeExchange({
      contentType: "application/json",
      body: '{"ok":true}',
      rawBodySaved: false,
      savedTo: "/project/downloads/out.json",
    });
    useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
    render(<HttpClientView />);

    expect(screen.getByText("Saved to")).toBeTruthy();
    const link = screen.getByRole("button", { name: "/project/downloads/out.json" });
    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith("/project/downloads/out.json", { focus: true });
  });

  it("includes Save Response… in the response body context menu", async () => {
    const ex = makeExchange({ contentType: "text/plain", body: "hello", rawBodySaved: false });
    useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
    render(<HttpClientView />);
    render(<ContextMenuHost />);

    fireEvent.contextMenu(screen.getByLabelText("Response body"), { clientX: 10, clientY: 10 });
    const items = useContextMenuStore.getState().menu?.items ?? [];
    expect(items.at(-1)).toMatchObject({ kind: "action", action: SAVE_RESPONSE_BODY });

    fireEvent.click(screen.getByRole("menuitem", { name: /Save Response…/ }));
    await waitFor(() => expect(httpSaveResponse).toHaveBeenCalledWith("e1", "/tmp/report.pdf"));
  });
});
