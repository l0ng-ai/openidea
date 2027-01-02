import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import { provideNotificationService } from "@/workbench/contributions";
import { ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";

const { executeAction, readClipboardPlainText, writeClipboardText } = vi.hoisted(() => ({
  executeAction: vi.fn(async () => {}),
  readClipboardPlainText: vi.fn(async () => "expected\n"),
  writeClipboardText: vi.fn(async (_text: string) => {}),
}));
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction,
}));
vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/clipboard")>()),
  readClipboardPlainText,
  writeClipboardText,
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 20, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

const notify = vi.fn();
beforeEach(() => {
  usePlatform.setState({ os: "macos" });
  useProject.setState({ settings: null });
  window.getSelection()?.removeAllRanges();
  executeAction.mockClear();
  readClipboardPlainText.mockClear();
  readClipboardPlainText.mockResolvedValue("expected\n");
  notify.mockClear();
  provideNotificationService({ notify } as unknown as Parameters<typeof provideNotificationService>[0]);
});
afterEach(() => act(hideContextMenu));

function setup(text: string) {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text });
  model.flush();
  render(<ConsoleView model={model} version={1} softWrap={false} follow={false} onFollowChange={() => {}} cwd="/" />);
  return screen.getByRole("log");
}

function selectRows(log: HTMLElement, from: number, to: number) {
  const rows = log.querySelectorAll("[data-index]");
  const range = document.createRange();
  range.setStart(rows[from]!, 0);
  range.setEnd(rows[to]!, rows[to]!.childNodes.length);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

function menuLabels(log: HTMLElement) {
  fireEvent.contextMenu(log.querySelector("[data-index]")!);
  return (useContextMenuStore.getState().menu?.items ?? []).map((i) => ("label" in i ? i.label : "-"));
}

async function compare(log: HTMLElement) {
  fireEvent.contextMenu(log.querySelector("[data-index]")!);
  const item = (useContextMenuStore.getState().menu?.items ?? []).find(
    (i) => "label" in i && i.label === "Compare with Clipboard",
  ) as { disabled?: boolean; run: () => void };
  expect(item.disabled).toBeFalsy();
  await act(async () => item.run());
}

it("sits after Copy All in the context menu", () => {
  const labels = menuLabels(setup("one\n"));
  expect(labels.indexOf("Compare with Clipboard")).toBe(labels.indexOf("Copy All") + 1);
});

it("compares the clipboard with the selected output", async () => {
  const log = setup("one\ntwo\nthree\n");
  selectRows(log, 1, 1);
  const selected = window.getSelection()!.toString();
  await compare(log);
  expect(readClipboardPlainText).toHaveBeenCalledOnce();
  expect(executeAction).toHaveBeenCalledOnce();
  const [id, arg] = executeAction.mock.calls[0] as unknown as [string, Record<string, unknown>];
  expect(id).toBe("diff.compareTexts");
  expect(arg).toMatchObject({
    title: "Clipboard ↔ Console (selection)",
    left: { text: "expected\n", label: "From Clipboard" },
    right: { text: selected, label: "Selection from Console" },
  });
  expect(selected).toContain("two");
  expect(selected).not.toContain("one");
});

it("compares the same text Copy copies for a selection across rows", async () => {
  const log = setup("one\ntwo\nthree\n");
  selectRows(log, 0, 1);
  fireEvent.contextMenu(log.querySelector("[data-index]")!);
  const copy = (useContextMenuStore.getState().menu?.items ?? []).find((i) => "label" in i && i.label === "Copy") as {
    run: () => void;
  };
  act(() => copy.run());
  act(hideContextMenu);
  await compare(log);
  const copied = writeClipboardText.mock.calls.at(-1)![0];
  const arg = (executeAction.mock.calls[0] as unknown as [string, { right: { text: string } }])[1];
  expect(arg.right.text).toBe(copied);
  expect(arg.right.text).toBe("one\ntwo\n");
});

it("compares the whole output without a selection", async () => {
  const log = setup("alpha\nbeta\n");
  await compare(log);
  const arg = (executeAction.mock.calls[0] as unknown as [string, Record<string, unknown>])[1];
  expect(arg).toMatchObject({
    title: "Clipboard ↔ Console",
    right: { text: "alpha\nbeta", label: "Console" },
  });
});

it("compares the whole buffer after Select All", async () => {
  const log = setup("alpha\nbeta\n");
  fireEvent.keyDown(log, { key: "a", code: "KeyA", metaKey: true });
  await compare(log);
  const arg = (executeAction.mock.calls[0] as unknown as [string, Record<string, unknown>])[1];
  expect(arg).toMatchObject({ right: { text: "alpha\nbeta", label: "Selection from Console" } });
});

it("opens a new diff tab for each comparison", async () => {
  const log = setup("alpha\n");
  await compare(log);
  await compare(log);
  const paths = executeAction.mock.calls.map((c) => (c as unknown as [string, { path: string }])[1].path);
  expect(new Set(paths).size).toBe(2);
});

it("opens no diff and says so when the clipboard can't be read", async () => {
  readClipboardPlainText.mockRejectedValueOnce(new Error("denied"));
  const log = setup("alpha\n");
  await compare(log);
  expect(executeAction).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "The clipboard could not be read" }));
});

it("compares an empty clipboard instead of refusing", async () => {
  readClipboardPlainText.mockResolvedValueOnce("");
  const log = setup("alpha\n");
  await compare(log);
  const arg = (executeAction.mock.calls[0] as unknown as [string, Record<string, unknown>])[1];
  expect(arg).toMatchObject({ left: { text: "" }, right: { text: "alpha" } });
});
