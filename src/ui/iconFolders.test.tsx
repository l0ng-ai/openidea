import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const SVG = '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M1 1H9" stroke="#6C707E"/></svg>';
const load = vi.hoisted(() => vi.fn<() => Promise<{ default: Record<string, string> }>>());

vi.mock("virtual:icons-core", () => ({ default: {} }));
vi.mock("virtual:icons-rest", () => ({ default: { "expui/fileTypes": load } }));

let icons: typeof import("./icons");
beforeEach(async () => {
  vi.resetModules();
  load.mockReset();
  icons = await import("./icons");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const files = { default: { "./expui/fileTypes/java.svg": SVG, "./expui/fileTypes/json.svg": SVG } };

it("loads a folder once, with the first of its icons drawn, and draws them again", async () => {
  load.mockResolvedValue(files);
  const { Icon } = icons;
  expect(load).not.toHaveBeenCalled();
  const { container } = render(
    <>
      <Icon name="file-java" />
      <Icon name="file-json" />
    </>,
  );
  expect(container.querySelector("path")).toBeNull();
  await act(async () => {});
  expect(container.querySelectorAll("path").length).toBeGreaterThanOrEqual(2);
  expect(load).toHaveBeenCalledTimes(1);
});

it("tries a folder that failed again when one of its icons is next drawn", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  load.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(files);
  const { Icon } = icons;
  render(<Icon name="file-java" />);
  await act(async () => {});
  const { container } = render(<Icon name="file-json" />);
  await act(async () => {});
  expect(load).toHaveBeenCalledTimes(2);
  expect(container.querySelector("path")).not.toBeNull();
});

it("draws icon markup again in detached tool windows too", async () => {
  load.mockResolvedValue(files);
  const { registerPopupDocument } = await import("./popupDocument");
  const detached = document.implementation.createHTMLDocument();
  const unregister = registerPopupDocument(detached);
  detached.body.innerHTML = icons.iconMarkup("file-java", 14)!;
  expect(detached.querySelector("path")).toBeNull();
  await act(async () => {});
  expect(detached.querySelector("path")).not.toBeNull();
  unregister();
});

it("fills pending markup in place without replacing existing SVG elements in the document", async () => {
  load.mockResolvedValue(files);
  const existing = document.createElement("div");
  existing.innerHTML =
    icons.iconMarkup("chevron-right", 14) ?? '<svg data-icon="existing" data-icon-size="14"><path d="M0 0h1z"/></svg>';
  const existingSvg = existing.querySelector("svg")!;
  const existingPath = existingSvg.querySelector("path")!;

  const pendingHost = document.createElement("div");
  pendingHost.innerHTML = icons.iconMarkup("file-java", 14)!;
  const pendingSvg = pendingHost.querySelector("svg")!;
  document.body.append(existing, pendingHost);

  try {
    expect(pendingSvg.querySelector("path")).toBeNull();
    await act(async () => {});
    expect(pendingHost.querySelector("svg")).toBe(pendingSvg);
    expect(pendingSvg.querySelector("path")).not.toBeNull();
    expect(existing.querySelector("svg")).toBe(existingSvg);
    expect(existingSvg.querySelector("path")).toBe(existingPath);
  } finally {
    existing.remove();
    pendingHost.remove();
  }
});
