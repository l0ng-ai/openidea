import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, within } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { hideContextMenu } from "@/ui";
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

const renderConsole = (model: ConsoleModel, version: number) => (
  <ConsoleView model={model} version={version} softWrap={false} follow={false} onFollowChange={() => {}} cwd="/" />
);

it("refreshes the open line on equal-length carriage-return overwrites (#12648)", () => {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text: "Run count:0" });
  const { container, rerender } = render(renderConsole(model, 1));
  const log = within(container).getByRole("log");
  expect(log.textContent).toContain("Run count:0");

  model.append({ kind: "stdout", text: "\rRun count:1" });
  rerender(renderConsole(model, 2));
  expect(log.textContent).toContain("Run count:1");
  expect(log.textContent).not.toContain("Run count:0");
});

it("refreshes the open line on carriage-return overwrites that change length", () => {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text: "progress 10%" });
  const { container, rerender } = render(renderConsole(model, 1));
  const log = within(container).getByRole("log");
  expect(log.textContent).toContain("progress 10%");

  model.append({ kind: "stdout", text: "\rprogress 100%" });
  rerender(renderConsole(model, 2));
  expect(log.textContent).toContain("progress 100%");
  expect(log.textContent).not.toContain("progress 10%");
});
