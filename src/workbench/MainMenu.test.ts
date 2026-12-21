import { describe, expect, it } from "vitest";
import { registerAction } from "@/platform/actions";
import { resolveMenuItems } from "@/ui/Menu";
import { menuItems, onLoneAlt, visibleMenuCount } from "./MainMenu";

it("reserves the overflow button only when needed and keeps at least one title", () => {
  const ends = [48, 102, 162, 218];
  expect(visibleMenuCount(ends, 218, 30)).toBe(4);
  expect(visibleMenuCount(ends, 217, 30)).toBe(3);
  expect(visibleMenuCount(ends, 192, 30)).toBe(3);
  expect(visibleMenuCount(ends, 191.5, 30)).toBe(2);
  expect(visibleMenuCount(ends, 50, 30)).toBe(1);
});

describe("lone Alt opens the main menu", () => {
  const key = (type: string, k: string, init: KeyboardEventInit = {}) =>
    window.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true, ...init }));
  it.each(["pointerup", "pointercancel", "blur"])("ignores Alt pressed during a drag but rearms after %s", (end) => {
    let opened = 0;
    const off = onLoneAlt(window, () => void opened++);
    const pointer = (type: string, pointerId: number) => window.dispatchEvent(new PointerEvent(type, { pointerId }));
    pointer("pointerdown", 1);
    pointer("pointerdown", 2);
    pointer("pointerup", 2);
    key("keydown", "Alt", { altKey: true });
    key("keyup", "Alt");
    const duringDrag = opened;
    if (end === "blur") window.dispatchEvent(new Event(end));
    else pointer(end, 1);
    key("keydown", "Alt", { altKey: true });
    key("keyup", "Alt");
    off();
    expect([duringDrag, opened]).toEqual([0, 1]);
  });
  it.each<[string, () => void, number]>([
    ["Alt alone", () => (key("keydown", "Alt", { altKey: true }), key("keyup", "Alt")), 1],
    [
      "Alt+1",
      () => (
        key("keydown", "Alt", { altKey: true }),
        key("keydown", "1", { altKey: true }),
        key("keyup", "1"),
        key("keyup", "Alt")
      ),
      0,
    ],
    [
      "Ctrl+Alt",
      () => (
        key("keydown", "Control", { ctrlKey: true }),
        key("keydown", "Alt", { ctrlKey: true, altKey: true }),
        key("keyup", "Alt")
      ),
      0,
    ],
    [
      "Alt+click",
      () => (
        key("keydown", "Alt", { altKey: true }),
        window.dispatchEvent(new Event("pointerdown")),
        key("keyup", "Alt")
      ),
      0,
    ],
    [
      "held Alt (repeat)",
      () => (
        key("keydown", "Alt", { altKey: true }),
        key("keydown", "Alt", { altKey: true, repeat: true }),
        key("keyup", "Alt")
      ),
      0,
    ],
  ])("%s", (_, press, expected) => {
    let opened = 0;
    const off = onLoneAlt(window, () => void opened++);
    press();
    off();
    expect(opened).toBe(expected);
  });
});

describe("main menu model", () => {
  it("maps menu nodes to menu items, localising spec labels only", () => {
    const items = menuItems([
      { kind: "action", id: "file.save", label: "Save All", hint: null, arg: null, checked: null },
      { kind: "separator" },
      {
        kind: "submenu",
        id: "openRecent",
        label: "Open Recent",
        children: [
          {
            kind: "action",
            id: "file.openRecentProject",
            label: "openidea  —  ~/openidea",
            hint: null,
            arg: "/p/openidea",
            checked: null,
          },
          { kind: "placeholder", id: "recent.none", label: "No Recent Projects" },
        ],
      },
    ]);
    expect(items[0]).toEqual({ kind: "action", action: "file.save", arg: undefined, label: "Save All" });
    expect(items[1]).toEqual({ kind: "separator" });
    expect(items[2]).toMatchObject({ id: "openRecent", label: "Open Recent" });
    const sub = (items[2] as { submenu: unknown[] }).submenu;
    expect(sub[0]).toEqual({
      kind: "action",
      action: "file.openRecentProject",
      arg: "/p/openidea",
      label: "openidea  —  ~/openidea",
    });
    expect(sub[1]).toMatchObject({ label: "No Recent Projects", disabled: true });
  });

  it("renders Open Recent host placeholders as non-selectable headers", () => {
    const items = menuItems([
      { kind: "placeholder", id: "recent.local", label: "Local" },
      { kind: "placeholder", id: "recent.section:ssh:dev@box:22", label: "SSH · dev@box:22" },
    ]);
    expect(items).toEqual([
      { kind: "header", label: "Local", verbatim: false },
      { kind: "header", label: "SSH · dev@box:22", verbatim: true },
    ]);
    expect(resolveMenuItems(items).map((r) => [r.kind, r.label])).toEqual([
      ["header", "Local"],
      ["header", "SSH · dev@box:22"],
    ]);
  });
});

describe("check marks in the main menu", () => {
  it("shows a frontend-listed item's own state, one row per argument", () => {
    const off = registerAction({ id: "test.mainMenu.widget", title: "Widget", run: () => {} });
    const node = (arg: string, checked: boolean) =>
      ({ kind: "action", id: "test.mainMenu.widget", label: arg, hint: null, arg, checked }) as const;
    const items = menuItems([node("memory", true), node("caret", false)]);
    expect(items[0]).toMatchObject({ action: "test.mainMenu.widget", arg: "memory", checked: true });
    const rows = resolveMenuItems(items);
    expect(rows.map((r) => [r.label, r.checked])).toEqual([
      ["memory", true],
      ["caret", false],
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
    off();
  });
});
