import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpExchange } from "@/platform/ipc";
import { getAction, registerAction } from "@/platform/actions";
import { ContextMenuHost, hideContextMenu, useContextMenuStore } from "@/ui";
import { prettyBody } from "./format";

const writeClipboardText = vi.hoisted(() => vi.fn(async (_text: string) => {}));
const status = vi.hoisted(() => vi.fn());

vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/clipboard")>()),
  writeClipboardText,
}));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  showStatusInfo: status,
}));
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  refreshHistory: vi.fn(async () => {}),
}));

const { useHttpClient } = await import("./store");
const { COPY_RESPONSE_BODY, copyResponseBodyAction } = await import("./copyResponse");
const { HttpClientView } = await import("./HttpClientView");

function exchange(contentType: string, body: string | null, truncated = false): HttpExchange {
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
      truncated,
      ttfbMs: 1,
      totalMs: 5,
    },
  };
}

function show(ex: HttpExchange) {
  useHttpClient.setState({ history: [ex.entry], exchanges: [ex], selected: "e1" });
  render(<HttpClientView />);
}

let disposeAction: (() => void) | undefined;

beforeEach(() => {
  disposeAction = registerAction(copyResponseBodyAction);
});

afterEach(() => {
  disposeAction?.();
  disposeAction = undefined;
  hideContextMenu();
  window.getSelection()?.removeAllRanges();
  writeClipboardText.mockClear();
  status.mockClear();
  useHttpClient.setState({ history: [], exchanges: [], selected: null });
});

describe("Copy Response Body", () => {
  it("registers as a parameterised action only enabled with response text", () => {
    const action = getAction(COPY_RESPONSE_BODY);
    expect(action).toMatchObject({
      id: "http.copyResponseBody",
      title: "Copy Response Body",
      icon: "copy",
      hidden: true,
    });
    expect(action!.enabled!({ ctx: {}, arg: { text: "body", truncated: false } })).toBe(true);
    expect(action!.enabled!({ ctx: {}, arg: undefined })).toBe(false);
  });

  it("copies the formatted body, and the raw body after Show Raw", async () => {
    const raw = '{"a":1}';
    show(exchange("application/json", raw));
    const button = screen.getByRole("button", { name: "Copy Response Body" });
    fireEvent.click(button);
    await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith(prettyBody("json", raw)));
    expect(status).toHaveBeenLastCalledWith("Copied the response body");

    fireEvent.click(screen.getByRole("button", { name: "Show Raw" }));
    writeClipboardText.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Copy Response Body" }));
    await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith(raw));
  });

  it.each([
    ["binary", "image/png", null],
    ["empty", "text/plain", ""],
  ])("is disabled for %s bodies", (_name, type, body) => {
    show(exchange(type, body));
    expect(screen.getByRole("button", { name: "Copy Response Body" })).toBeDisabled();
  });

  it("copies the received part of a truncated body and says it was truncated", async () => {
    show(exchange("text/plain", "partial text", true));
    fireEvent.click(screen.getByRole("button", { name: "Copy Response Body" }));
    await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith("partial text"));
    expect(status).toHaveBeenLastCalledWith("Copied the response body (truncated)");
  });

  it("adds Copy Response Body to the body context menu alongside Copy of a selection", async () => {
    show(exchange("text/plain", "hello world"));
    const body = screen.getByLabelText("Response body");
    const range = document.createRange();
    range.selectNodeContents(body);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    render(<ContextMenuHost />);
    fireEvent.contextMenu(body, { clientX: 10, clientY: 10 });

    const items = useContextMenuStore.getState().menu?.items ?? [];
    expect(items[0]).toMatchObject({ label: "Copy", disabled: false });
    expect(items).toContainEqual(expect.objectContaining({ kind: "action", action: COPY_RESPONSE_BODY }));

    fireEvent.click(screen.getByRole("menuitem", { name: /Copy Response Body/ }));
    await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith("hello world"));
  });
});
