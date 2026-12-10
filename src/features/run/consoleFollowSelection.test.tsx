import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";

const follow = vi.hoisted(() => ({ toIndex: vi.fn() }));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 20, key: index })),
    scrollToIndex: follow.toIndex,
    measureElement: () => {},
    measure: () => {},
  }),
}));

beforeEach(() => {
  follow.toIndex.mockClear();
  window.getSelection()?.removeAllRanges();
});

function setup() {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text: "one\ntwo\n" });
  model.flush();
  const element = (version: number, following: boolean) => (
    <ConsoleView model={model} version={version} softWrap follow={following} onFollowChange={() => {}} cwd="/" />
  );
  const view = render(element(1, true));
  const log = screen.getByRole("log");
  return {
    log,
    render: (version: number, following: boolean) => view.rerender(element(version, following)),
    append: (text: string, version: number) => {
      model.append({ kind: "stdout", text });
      model.flush();
      view.rerender(element(version, true));
    },
  };
}

/** A mouse selection of the first row, as it stands before `selectionchange` reaches the hook. */
function selectFirstRow(log: HTMLElement) {
  const row = log.querySelector('[data-index="0"]');
  if (!row) throw new Error("the first row is mounted");
  const range = document.createRange();
  range.selectNodeContents(row);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

describe("Following run output around a text selection", () => {
  it("scrolls to new output when nothing is selected", () => {
    const { append } = setup();
    follow.toIndex.mockClear();
    append("three\n", 2);
    expect(follow.toIndex).toHaveBeenCalled();
  });

  it("leaves the viewport alone while text is selected", () => {
    const { log, append } = setup();
    selectFirstRow(log);
    follow.toIndex.mockClear();
    append("three\n", 2);
    expect(follow.toIndex).not.toHaveBeenCalled();
  });

  it("scrolls when following is turned back on while the selection stands, and keeps following", () => {
    const { log, render, append } = setup();
    render(1, false);
    selectFirstRow(log);
    follow.toIndex.mockClear();
    render(1, true);
    expect(follow.toIndex).toHaveBeenCalled();
    expect(window.getSelection()?.isCollapsed ?? true).toBe(true);
    follow.toIndex.mockClear();
    append("three\n", 2);
    expect(follow.toIndex).toHaveBeenCalled();
  });
});
