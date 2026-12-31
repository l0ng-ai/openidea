import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";

const lookUp = vi.hoisted(() => vi.fn());
vi.mock("./navigate", async (original) => ({
  ...(await original<typeof import("./navigate")>()),
  resolveJvmLoggerLinks: lookUp,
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

const view = (model: ConsoleModel, version: number) => (
  <ConsoleView model={model} version={version} softWrap={false} follow={false} onFollowChange={() => {}} cwd="/" />
);

beforeEach(() => {
  lookUp.mockReset().mockImplementation(async (text: string) => {
    const start = text.indexOf("com.acme.Cart");
    const target = { path: "com.acme.Cart", resolve: "name", className: "com.acme.Cart", jvmClass: true };
    return start < 0 ? [] : [{ kind: "file", start, end: start + 13, target }];
  });
});

it("links a logger class once the pointer is on its line", async () => {
  const model = new ConsoleModel();
  model.append({
    kind: "stdout",
    text: "INFO com.acme.Cart - saved, see https://acme.test/1\nINFO com.acme.Cart - done\n",
  });
  render(view(model, 1));
  expect(lookUp).not.toHaveBeenCalled();
  expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual(["https://acme.test/1"]);

  fireEvent.mouseEnter(screen.getByText(/saved/));
  expect((await screen.findByText("com.acme.Cart")).getAttribute("role")).toBe("link");
  expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual(["com.acme.Cart", "https://acme.test/1"]);
  expect(lookUp).toHaveBeenCalledTimes(1);
});

it("looks again when the line under the pointer grows", async () => {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text: "INFO " });
  const { rerender } = render(view(model, 1));
  fireEvent.mouseEnter(screen.getByText("INFO"));
  model.append({ kind: "stdout", text: "com.acme.Cart - saved" });
  rerender(view(model, 2));
  expect((await screen.findByText("com.acme.Cart")).getAttribute("role")).toBe("link");
});
