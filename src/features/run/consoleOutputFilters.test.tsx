import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { compileOutputFilters, type OutputFilter } from "@/platform/outputFilters";
import { occurrenceNavigator } from "@/workbench/contributions";
import { ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";

const nav = vi.hoisted(() => ({ openTarget: vi.fn(async () => {}), resolveJvmLoggerLinks: vi.fn() }));
vi.mock("./navigate", async (original) => ({ ...(await original<typeof import("./navigate")>()), ...nav }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 20, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

const FILTERS = compileOutputFilters(["$FILE_PATH$ line $LINE$.*"]);

function output(text: string) {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text });
  return (filters?: readonly OutputFilter[]) => (
    <ConsoleView
      model={model}
      version={1}
      softWrap={false}
      follow={false}
      onFollowChange={() => {}}
      cwd="/work"
      occurrences="run"
      filters={filters}
    />
  );
}
const links = () => screen.queryAllByRole("link").map((link) => link.textContent);

beforeEach(() => {
  nav.openTarget.mockClear();
  nav.resolveJvmLoggerLinks.mockReset().mockResolvedValue([]);
});

it("opens the file of a filter's link, by click and by Next Occurrence", () => {
  render(output("start\nsrc/a.c line 12 unused\n")(FILTERS));
  const target = { path: "src/a.c", line: 12, resolve: "path" };
  fireEvent.click(screen.getByRole("link", { name: "src/a.c line 12 unused" }));
  expect(nav.openTarget).toHaveBeenLastCalledWith(target, "/work", true, undefined, undefined);

  act(() => void expect(occurrenceNavigator("run")!.go(1, false)).toEqual({ index: 1, total: 1 }));
  expect(nav.openTarget).toHaveBeenLastCalledWith(target, "/work", false, undefined, undefined);
});

it("follows a change of the filters in output already shown", () => {
  const view = output("src/a.c line 12\n");
  const { rerender } = render(view());
  expect(links()).toEqual([]);
  rerender(view(FILTERS));
  expect(links()).toEqual(["src/a.c line 12"]);
  rerender(view());
  expect(links()).toEqual([]);
});

it("keeps a filter's link whole when a logger class is found inside it", async () => {
  const text = "src/a.c line 12 com.acme.Cart";
  nav.resolveJvmLoggerLinks.mockResolvedValue([
    { kind: "file", start: 16, end: 29, target: { path: "com.acme.Cart", resolve: "name", jvmClass: true } },
  ]);
  render(output(text + "\n")(FILTERS));
  await act(async () => void fireEvent.mouseEnter(screen.getByText(text)));
  expect(nav.resolveJvmLoggerLinks).toHaveBeenCalled();
  expect(links()).toEqual([text]);
});
