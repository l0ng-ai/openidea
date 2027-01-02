import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, within } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import { ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 20, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

beforeEach(() => useProject.setState({ settings: null }));
afterEach(() => act(hideContextMenu));

function pauseItem(log: Element) {
  fireEvent.contextMenu(log);
  const items = useContextMenuStore.getState().menu?.items ?? [];
  return items.find((i) => "label" in i && i.label === "Pause Output") as
    | { checked?: boolean; run?: () => void }
    | undefined;
}

it("Pause Output keeps the output on screen until it is resumed, then shows what arrived meanwhile", () => {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text: "first\nsecond " });
  const view = (version: number) => (
    <ConsoleView model={model} version={version} softWrap={false} follow={false} onFollowChange={() => {}} cwd="/" />
  );
  const { container, rerender } = render(view(1));
  const log = within(container).getByRole("log");
  expect(pauseItem(log)?.checked).toBe(false);
  act(() => pauseItem(log)!.run!());

  // The open line and new lines keep arriving while paused, but are not shown.
  model.append({ kind: "stdout", text: "half\nthird\n" });
  rerender(view(2));
  expect(log.textContent).toContain("first");
  expect(log.textContent).toContain("second");
  expect(log.textContent).not.toContain("half");
  expect(log.textContent).not.toContain("third");
  expect(pauseItem(log)?.checked).toBe(true);

  act(() => pauseItem(log)!.run!());
  expect(log.textContent).toContain("second half");
  expect(log.textContent).toContain("third");
});

it("keeps a console paused when another session's console is shown and it is shown again (#10704)", () => {
  const a = new ConsoleModel();
  const b = new ConsoleModel();
  a.append({ kind: "stdout", text: "a1\n" });
  b.append({ kind: "stdout", text: "b1\n" });
  const view = (model: ConsoleModel, version: number) => (
    <ConsoleView model={model} version={version} softWrap={false} follow={false} onFollowChange={() => {}} cwd="/" />
  );
  const first = render(view(a, 1));
  act(() => pauseItem(within(first.container).getByRole("log"))!.run!());
  first.unmount();

  const second = render(view(b, 1));
  const other = within(second.container).getByRole("log");
  expect(pauseItem(other)?.checked).toBe(false);
  act(() => pauseItem(other)!.run!());
  second.unmount();

  a.append({ kind: "stdout", text: "a2\n" });
  const again = render(view(a, 2));
  const log = within(again.container).getByRole("log");
  expect(log.textContent).toContain("a1");
  expect(log.textContent).not.toContain("a2");
  expect(pauseItem(log)?.checked).toBe(true);
  act(() => pauseItem(log)!.run!());
  expect(log.textContent).toContain("a2");
  expect(b.paused).not.toBeNull();
});

function clearItem(log: Element) {
  fireEvent.contextMenu(log);
  const items = useContextMenuStore.getState().menu?.items ?? [];
  return items.find((i) => "label" in i && i.label === "Clear All") as { run?: () => void } | undefined;
}

it("Clear All empties the console but keeps it paused, resuming only shows post-clear output (#11187)", () => {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text: "before clear\n" });
  const view = (version: number) => (
    <ConsoleView
      model={model}
      version={version}
      softWrap={false}
      follow={false}
      onFollowChange={() => {}}
      cwd="/"
      onClear={() => model.clear()}
    />
  );
  const { container, rerender } = render(view(1));
  const log = within(container).getByRole("log");
  act(() => pauseItem(log)!.run!());
  expect(log.textContent).toContain("before clear");

  // Clear All via the context menu: the screen empties but the pause stays on.
  act(() => clearItem(log)!.run!());
  rerender(view(2));
  expect(log.textContent).toBe("");
  expect(pauseItem(log)?.checked).toBe(true);

  // The process keeps writing while paused; resuming shows only what arrived after the clear.
  model.append({ kind: "stdout", text: "after clear\n" });
  rerender(view(3));
  expect(log.textContent).toBe("");
  act(() => pauseItem(log)!.run!());
  expect(log.textContent).toContain("after clear");
  expect(log.textContent).not.toContain("before clear");
});
