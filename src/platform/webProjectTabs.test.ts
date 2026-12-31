import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { webTab } from "./webBridge";
import { startWebTabs } from "./webProjectTabs";

beforeEach(() => {
  const script = document.createElement("script");
  script.type = "module";
  script.src = "/main.js";
  document.head.append(script);
  // jsdom has no window focus implementation.
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  document.head.replaceChildren();
  document.body.replaceChildren();
  sessionStorage.clear();
});

function expectTabVisibility(frame: HTMLIFrameElement, visible: boolean) {
  const style = getComputedStyle(frame);
  expect(style.display).not.toBe("none");
  expect(style.visibility).toBe(visible ? "visible" : "hidden");
  expect(frame.inert).toBe(!visible);
}

it("opens a project inside the page, focuses an existing tab and honours a cancelled close", async () => {
  const frame = vi.spyOn(window, "frameElement", "get");
  startWebTabs("main");
  frame.mockReturnValue(document.querySelector("iframe"));
  const first = webTab()!;
  first.projectChanged("/alpha", "alpha");

  const open = (path: string) => first.command("window_open_project", { path, inTab: true });
  const result = await open("/beta");
  frame.mockReturnValue(document.querySelector('iframe[title="beta"]'));
  const second = webTab()!;
  expect(result).toEqual({ kind: "opened", label: second.label });
  expectTabVisibility(first.frame, false);
  expectTabVisibility(second.frame, true);
  expect(second.root).toBe("/beta");
  expect(second.label).not.toBe(first.label);

  expect(await open("/alpha")).toEqual({ kind: "focused", label: first.label });
  expectTabVisibility(first.frame, true);
  expectTabVisibility(second.frame, false);
  expect(document.querySelectorAll("iframe")).toHaveLength(2);

  second.close = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const close = () => first.command("window_group_close", { label: second.label });
  await close();
  expect(second.frame.isConnected).toBe(true);
  expectTabVisibility(second.frame, true);
  await close();
  expect(second.frame.isConnected).toBe(false);
  expectTabVisibility(first.frame, true);
});

it("keeps background workbenches in layout when restoring a tab group", () => {
  const key = JSON.stringify(["openidea.web.tabs.v1", location.pathname, "main", null]);
  const tabs = [
    { label: "main", root: "/alpha" },
    { label: "web-2", root: "/beta" },
  ];
  sessionStorage.setItem(key, JSON.stringify({ active: "web-2", tabs }));
  startWebTabs("main");
  expectTabVisibility(document.querySelector('iframe[title="alpha"]')!, false);
  expectTabVisibility(document.querySelector('iframe[title="beta"]')!, true);
});
