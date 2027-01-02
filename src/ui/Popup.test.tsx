import { useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { getContext, setContext } from "@/platform/context";
import { registerAction } from "@/platform/actions";
import { usePlatform } from "@/platform/platformInfo";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { Popup } from "./Popup";
import { ContextMenuHost, Menu, MenuList, hideContextMenu, showContextMenu, useContextMenuStore } from "./Menu";
import menuStyles from "./Menu.module.css";
import speedSearchStyles from "./SpeedSearchQuery.module.css";
import popupStyles from "./Popup.module.css";
import { Dialog } from "./Dialog";
import { Icon } from "./icons";

/**
 * Types `text` into the focused menu one key at a time, as speed search sees it.
 */
function typeInMenu(text: string) {
  for (const key of text) {
    fireEvent.keyDown(document.activeElement!, { key });
  }
}

function Harness({ onClose }: { onClose?: (r: string) => void }) {
  const [open, setOpen] = useState(true);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref}>anchor</button>
      <button>outside</button>
      <Popup
        open={open}
        anchor={ref}
        aria-label="Test popup"
        onClose={(r) => {
          onClose?.(r);
          setOpen(false);
        }}
      >
        <button>inside</button>
      </Popup>
    </>
  );
}

describe("Popup", () => {
  it("skips a disabled autofocus control", () => {
    render(
      <Popup open anchor={{ x: 0, y: 0 }} onClose={() => {}}>
        <input disabled data-autofocus />
        <button data-autofocus>Choose</button>
      </Popup>,
    );
    expect(document.activeElement).toBe(screen.getByText("Choose"));
  });

  it("keeps focus inside when the requested target cannot take focus", () => {
    render(
      <Popup open anchor={{ x: 0, y: 0 }} onClose={() => {}}>
        <div data-autofocus />
      </Popup>,
    );
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("closes on Escape, publishes popupOpen and restores focus", () => {
    const onClose = vi.fn();
    const anchorFocus = document.createElement("button");
    document.body.appendChild(anchorFocus);
    anchorFocus.focus();
    render(<Harness onClose={onClose} />);
    expect(screen.getByRole("dialog", { name: "Test popup" })).toBeInTheDocument();
    expect(getContext().popupOpen).toBe(true);
    expect(document.activeElement).toBe(screen.getByText("inside"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onClose).toHaveBeenCalledWith("escape");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getContext().popupOpen).toBe(false);
    expect(document.activeElement).toBe(anchorFocus);
    anchorFocus.remove();
  });

  it("consumes just the dismissing phone tap, even when the popup unmounts before click", () => {
    const root = document.documentElement;
    root.dataset.formFactor = "phone";
    try {
      render(<Harness />);
      const outside = screen.getByText("outside");
      const click = vi.fn();
      outside.addEventListener("click", click);
      fireEvent.pointerDown(outside, { pointerType: "touch" });
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(outside, { detail: 1 });
      expect(click).not.toHaveBeenCalled();
      fireEvent.pointerDown(outside, { pointerType: "touch" });
      fireEvent.click(outside, { detail: 1 });
      expect(click).toHaveBeenCalledOnce();
    } finally {
      delete root.dataset.formFactor;
    }
  });

  it("closes on outside pointer down but not inside or on the anchor", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    fireEvent.pointerDown(screen.getByText("inside"));
    fireEvent.pointerDown(screen.getByText("anchor"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByText("outside"));
    expect(onClose).toHaveBeenCalledWith("outside");
  });

  it("closes when the app window is deactivated, but not when focus moves into a frame", () => {
    vi.useFakeTimers();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const onClose = vi.fn();
      render(<Harness onClose={onClose} />);
      fireEvent.blur(window);
      act(() => void vi.runAllTimers());
      expect(onClose).not.toHaveBeenCalled();
      hasFocus.mockReturnValue(false);
      fireEvent.blur(window);
      act(() => void vi.runAllTimers());
      expect(onClose).toHaveBeenCalledWith("outside");
    } finally {
      hasFocus.mockRestore();
      vi.useRealTimers();
    }
  });

  it("only the top-most layer handles Escape", () => {
    const outer = vi.fn();
    const inner = vi.fn();
    const ui = (withPopup: boolean) => (
      <Dialog open onClose={outer} title="Outer">
        <Popup open={withPopup} anchor={{ x: 0, y: 0 }} onClose={inner} aria-label="Inner">
          <button>x</button>
        </Popup>
      </Dialog>
    );
    const { rerender } = render(ui(false));
    rerender(ui(true));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it("resizes by its right edge, bottom edge and corner within the minimums, and reports each size", () => {
    const onResized = vi.fn();
    const onResizeStart = vi.fn();
    render(
      <Popup
        open
        anchor={{ x: 0, y: 0 }}
        onClose={() => {}}
        aria-label="Branches"
        resizable="both"
        minWidth={200}
        minHeight={100}
        initialSize={{ w: 400, h: 300 }}
        onResizeStart={onResizeStart}
        onResized={onResized}
      >
        <div>rows</div>
      </Popup>,
    );
    const popup = screen.getByRole("dialog", { name: "Branches" });
    expect([popup.style.width, popup.style.height]).toEqual(["400px", "300px"]);
    expect(popup.hasAttribute("data-resized")).toBe(true);
    // jsdom lays nothing out: the popup measures what its style says, at the origin.
    popup.getBoundingClientRect = () =>
      new DOMRect(0, 0, parseFloat(popup.style.width), parseFloat(popup.style.height));
    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0 });
    fireEvent.pointerUp(window);
    expect(onResizeStart).not.toHaveBeenCalled();
    const drag = (handle: Element, dx: number, dy: number) => {
      fireEvent.pointerDown(handle, { button: 0, clientX: 0, clientY: 0 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: dx, clientY: dy });
      fireEvent.pointerUp(window);
      return [popup.style.width, popup.style.height];
    };
    expect(drag(popup.querySelector(`.${popupStyles.resizeRight}`)!, 100, 50)).toEqual(["500px", "300px"]);
    expect(drag(popup.querySelector(`.${popupStyles.resizeBottom}`)!, 50, -100)).toEqual(["500px", "200px"]);
    expect(drag(screen.getByRole("separator", { name: "Resize" }), -1000, -1000)).toEqual(["200px", "100px"]);
    expect(onResized.mock.calls).toEqual([[{ w: 500, h: 300 }], [{ w: 500, h: 200 }], [{ w: 200, h: 100 }]]);
    expect(onResizeStart).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["top-start", "Top", "Right", [50, -100], ["450px", "400px"]],
    ["top-end", "Top", "Left", [-50, -100], ["450px", "400px"]],
    ["bottom-end", "Bottom", "Left", [-50, 50], ["450px", "350px"]],
  ] as const)("resizes a %s popup by the edges away from its anchor", (placement, y, x, [dx, dy], expected) => {
    render(
      <Popup
        open
        anchor={{ x: 500, y: 500 }}
        placement={placement}
        onClose={() => {}}
        aria-label="Branches"
        resizable="both"
        initialSize={{ w: 400, h: 300 }}
      >
        <div>rows</div>
      </Popup>,
    );
    // Dragged before jsdom, which lays nothing out, positions it: the placement is the requested one.
    const popup = screen.getByRole("dialog", { name: "Branches" });
    // Away from the window's origin, so there is room to grow to the left and up.
    popup.getBoundingClientRect = () =>
      new DOMRect(500, 400, parseFloat(popup.style.width), parseFloat(popup.style.height));
    const corner = screen.getByRole("separator", { name: "Resize" });
    fireEvent.pointerDown(corner, { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: dx, clientY: dy });
    fireEvent.pointerUp(window);
    expect([popup.style.width, popup.style.height]).toEqual(expected);
    expect(popup.querySelector(`.${popupStyles[`resize${y}`]}`)).not.toBeNull();
    expect(popup.querySelector(`.${popupStyles[`resize${x}`]}`)).not.toBeNull();
  });

  it("holds the anchored top-left corner when resizing a viewport-shifted bottom-start popup", () => {
    render(
      <Popup
        open
        anchor={{ x: 600, y: 450 }}
        onClose={() => {}}
        aria-label="Targets"
        resizable="both"
        initialSize={{ w: 700, h: 500 }}
      >
        <div>rows</div>
      </Popup>,
    );
    const popup = screen.getByRole("dialog", { name: "Targets" });
    popup.getBoundingClientRect = () =>
      new DOMRect(200, 150, parseFloat(popup.style.width), parseFloat(popup.style.height));
    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: -150, clientY: -100 });
    fireEvent.pointerUp(window);
    expect([popup.style.width, popup.style.height]).toEqual(["550px", "400px"]);
    expect([popup.style.left, popup.style.top]).toEqual(["200px", "150px"]);
    fireEvent(window, new Event("resize"));
    expect([popup.style.left, popup.style.top]).not.toEqual(["200px", "150px"]);
  });

  it("keeps a centered popup centered instead of pinning left/top on resize", () => {
    render(
      <Popup
        open
        anchor="center"
        onClose={() => {}}
        aria-label="Centered"
        resizable="both"
        initialSize={{ w: 400, h: 300 }}
      >
        <div>rows</div>
      </Popup>,
    );
    const popup = screen.getByRole("dialog", { name: "Centered" });
    popup.getBoundingClientRect = () =>
      new DOMRect(312, 234, parseFloat(popup.style.width), parseFloat(popup.style.height));
    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerUp(window);
    expect([popup.style.width, popup.style.height]).toEqual(["460px", "340px"]);
    expect([popup.style.left, popup.style.top]).toEqual(["", ""]);
  });

  it("lets go of the held edges when the window is resized, keeping the size", () => {
    render(
      <Popup
        open
        anchor={{ x: 500, y: 500 }}
        placement="top-end"
        onClose={() => {}}
        aria-label="Branches"
        resizable="both"
        initialSize={{ w: 400, h: 300 }}
      >
        <div>rows</div>
      </Popup>,
    );
    const popup = screen.getByRole("dialog", { name: "Branches" });
    popup.getBoundingClientRect = () => new DOMRect(500, 400, 400, 300);
    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: -50, clientY: -50 });
    fireEvent.pointerUp(window);
    expect([popup.style.right, popup.style.bottom]).not.toContain("");
    fireEvent(window, new Event("resize"));
    expect([popup.style.right, popup.style.bottom]).toEqual(["", ""]);
    expect([popup.style.width, popup.style.height]).toEqual(["450px", "350px"]);
  });

  it("releases resize listeners and cursor lock when pointercancel interrupts a resize", () => {
    const onResized = vi.fn();
    render(
      <Popup
        open
        anchor={{ x: 0, y: 0 }}
        onClose={() => {}}
        aria-label="Branches"
        resizable="both"
        minWidth={200}
        minHeight={100}
        initialSize={{ w: 400, h: 300 }}
        onResized={onResized}
      >
        <div>rows</div>
      </Popup>,
    );
    const popup = screen.getByRole("dialog", { name: "Branches" });
    popup.getBoundingClientRect = () =>
      new DOMRect(0, 0, parseFloat(popup.style.width), parseFloat(popup.style.height));
    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerCancel(window);
    expect(onResized).toHaveBeenCalledTimes(1);
    expect(onResized).toHaveBeenCalledWith({ w: 460, h: 340 });
    expect(document.querySelector("[data-drag-cursor-surface]")).toBeNull();
    fireEvent.pointerMove(window, { buttons: 1, clientX: 200, clientY: 200 });
    expect([popup.style.width, popup.style.height]).toEqual(["460px", "340px"]);
  });

  it("has no resize handles and ignores a remembered size unless resizable", () => {
    render(
      <Popup open anchor={{ x: 0, y: 0 }} onClose={() => {}} aria-label="Menu" initialSize={{ w: 400, h: 300 }}>
        <div>rows</div>
      </Popup>,
    );
    expect(screen.getByRole("dialog", { name: "Menu" }).style.width).toBe("");
    expect(screen.getByRole("dialog", { name: "Menu" }).hasAttribute("data-resized")).toBe(false);
    expect(screen.queryByRole("separator", { name: "Resize" })).toBeNull();
  });
});

describe("Menu", () => {
  it("navigates with arrows, skips disabled items, runs actions and closes", async () => {
    const run = vi.fn();
    const actionRun = vi.fn();
    const dispose = registerAction({ id: "test.menuAction", title: "From Action", run: actionRun });
    const onClose = vi.fn();
    render(
      <Menu
        open
        onClose={onClose}
        anchor={{ x: 0, y: 0 }}
        items={[
          { label: "First", run },
          { label: "Disabled", disabled: true },
          { kind: "separator" },
          { kind: "action", action: "test.menuAction" },
          { kind: "action", action: "missing.action" },
        ]}
      />,
    );
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["First", "Disabled", "From Action"]);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[2]);
    await act(async () => {
      fireEvent.keyDown(items[2]!, { key: "Enter" });
    });
    expect(onClose).toHaveBeenCalled();
    expect(actionRun).toHaveBeenCalled();
    dispose();
  });
});

describe("Menu shortcuts", () => {
  const initialKeymap = useKeymap.getState();
  const initialOs = usePlatform.getState().os;
  const release: (() => void)[] = [];
  const register = (action: Parameters<typeof registerAction>[0]) => release.push(registerAction(action));
  const press = (key: string, init?: KeyboardEventInit) => fireEvent.keyDown(document.activeElement!, { key, ...init });
  const open = (items: Parameters<typeof showContextMenu>[1], options?: Parameters<typeof showContextMenu>[2]) =>
    act(() => showContextMenu({ x: 0, y: 0 }, items, options));

  beforeEach(() => {
    usePlatform.setState({ os: "windows" });
    useKeymap.setState({ preset: "intellij-windows", overrides: {} });
    release.push(installKeyboardDispatcher());
  });

  afterEach(() => {
    act(() => hideContextMenu());
    release.splice(0).forEach((dispose) => dispose());
    useKeymap.setState(initialKeymap);
    usePlatform.setState({ os: initialOs });
  });

  it("dismisses the original menu and restores focus after a global shortcut runs", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    const run = vi.fn();
    register({
      id: "test.menuFallback",
      title: "Run globally",
      run: () => {
        run(useContextMenuStore.getState().menu, document.activeElement);
        return pending;
      },
    });
    useKeymap.setState({ overrides: { "test.menuFallback": ["Ctrl+F9"] } });
    render(
      <>
        <button>Source</button>
        <ContextMenuHost />
      </>,
    );
    const source = screen.getByRole("button", { name: "Source" });
    source.focus();
    open([{ label: "Original" }]);
    const menu = useContextMenuStore.getState().menu;
    const original = screen.getByRole("menuitem", { name: "Original" });
    expect(original).toHaveFocus();
    press("F10", { ctrlKey: true });
    expect(original).toHaveFocus();
    expect(run).not.toHaveBeenCalled();

    await act(async () => press("F9", { ctrlKey: true }));
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(menu, original);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(source).toHaveFocus();
    finish();
  });

  it("keeps the chooser opened by a global shortcut in the same host", async () => {
    register({
      id: "test.menuFallback",
      title: "Open chooser",
      run: () => showContextMenu("center", [{ label: "Choice" }], { title: "Chooser" }),
    });
    useKeymap.setState({ overrides: { "test.menuFallback": ["Ctrl+F9"] } });
    render(<ContextMenuHost />);
    open([{ label: "Original" }]);

    await act(async () => press("F9", { ctrlKey: true }));
    expect(screen.queryByRole("menuitem", { name: "Original" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Choice" })).toHaveFocus();
  });

  it("closes before the row's before hook and opens a dialog for the original argument", async () => {
    const arg = { path: "picked.txt" };
    const calls: unknown[] = [];
    const fallback = vi.fn();
    let showDialog: (open: boolean) => void;
    function Owner() {
      const [open, setOpen] = useState(false);
      useEffect(() => {
        showDialog = setOpen;
      }, []);
      return (
        <>
          <button>Source</button>
          <ContextMenuHost />
          <Dialog open={open} title="Result" onClose={() => setOpen(false)}>
            <input aria-label="Result input" />
          </Dialog>
        </>
      );
    }
    const before = vi.fn(async () => {
      expect(screen.queryByRole("menu")).toBeNull();
      expect(screen.getByRole("button", { name: "Source" })).toHaveFocus();
      calls.push("before");
    });
    register({
      id: "test.menuTarget",
      title: "Run on selection",
      visibleWhen: "testMenuVisible",
      keyWhen: "testMenuSourceFocus",
      run: ({ arg }) => {
        calls.push(arg);
        showDialog(true);
      },
    });
    register({ id: "test.menuFallback", title: "Run globally", run: fallback });
    useKeymap.setState({ overrides: { "test.menuTarget": ["Ctrl+F9"], "test.menuFallback": ["Ctrl+F9"] } });
    render(<Owner />);
    const source = screen.getByRole("button", { name: "Source" });
    source.focus();
    open([{ kind: "action", action: "test.menuTarget", arg, before, context: { testMenuVisible: true } }]);
    await act(async () => {
      press("F9", { ctrlKey: true });
    });
    expect(calls).toEqual(["before", arg]);
    expect(fallback).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Result input" })).toHaveFocus();
    press("Escape");
    expect(source).toHaveFocus();
  });

  it("uses live bindings for closure rows and consumes only matching disabled rows", async () => {
    const run = vi.fn();
    const disabled = vi.fn();
    const runWithModifier = vi.fn();
    const fallback = vi.fn();
    register({ id: "test.menuFallback", title: "Run globally", run: fallback });
    const globalBinding = { "test.menuFallback": ["Ctrl+F9", "Ctrl+F10"] };
    useKeymap.setState({
      overrides: { ...globalBinding, "test.menuRow": ["Ctrl+F9"], "test.disabledRow": ["Ctrl+F10"] },
    });
    render(<ContextMenuHost />);
    const disabledRow = { label: "Disabled", shortcutAction: "test.disabledRow", disabled: true, run: disabled };
    open([disabledRow]);
    expect(screen.getByRole("menu")).toHaveFocus();
    press("F10", { ctrlKey: true });
    expect(fallback).not.toHaveBeenCalled();
    const runRow = { label: "Run", shortcutAction: "test.menuRow", keepOpen: true, run, runWithModifier };
    open([runRow, disabledRow]);
    press("F9", { ctrlKey: true });
    press("F10", { ctrlKey: true });
    expect(run).toHaveBeenCalledOnce();
    expect(runWithModifier).not.toHaveBeenCalled();
    expect(disabled).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeVisible();

    act(() => useKeymap.setState({ overrides: { ...globalBinding, "test.menuRow": ["Ctrl+F11", "Ctrl+F12"] } }));
    expect(screen.getByRole("menuitem", { name: /^Run/ })).toHaveTextContent("Ctrl+F11");
    await act(async () => press("F9", { ctrlKey: true }));
    expect(fallback).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();

    open([runRow, disabledRow]);
    press("F12", { ctrlKey: true });
    expect(fallback).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(2);

    act(() => useKeymap.setState({ overrides: { ...globalBinding, "test.menuRow": [] } }));
    expect(screen.getByRole("menuitem", { name: "Run" })).toHaveTextContent(/^Run$/);
    press("F11", { ctrlKey: true });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("limits matches to the focused top layer, including an opened submenu", () => {
    const parent = vi.fn();
    const child = vi.fn();
    const fallback = vi.fn();
    register({ id: "test.menuFallback", title: "Fall back", run: fallback });
    useKeymap.setState({ overrides: { "test.menuRow": ["Ctrl+F9"], "test.menuFallback": ["Ctrl+F9"] } });
    render(<ContextMenuHost />);
    open([
      { label: "Parent", shortcutAction: "test.menuRow", keepOpen: true, run: parent },
      { label: "Nested", submenu: [{ label: "Child", shortcutAction: "test.menuRow", keepOpen: true, run: child }] },
    ]);
    press("F9", { ctrlKey: true });
    expect(parent).toHaveBeenCalledOnce();
    expect(child).not.toHaveBeenCalled();

    press("ArrowDown");
    press("ArrowRight");
    press("F9", { ctrlKey: true });
    expect(child).toHaveBeenCalledOnce();
    expect(parent).toHaveBeenCalledOnce();

    const cover = render(
      <Popup open anchor="center" autoFocus={false} aria-label="Cover" onClose={() => {}}>
        <span />
      </Popup>,
    );
    press("F9", { ctrlKey: true });
    expect(fallback).toHaveBeenCalledOnce();
    expect(child).toHaveBeenCalledOnce();
    cover.unmount();
    press("Escape");
    press("F9", { ctrlKey: true });
    expect(parent).toHaveBeenCalledTimes(2);
  });

  it("keeps mnemonics, navigation and chooser search ahead of menu shortcuts", () => {
    const visit = vi.fn();
    const run = vi.fn();
    useKeymap.setState({
      overrides: { "test.menuRow": ["Enter", "Space", "Down", "Escape", "1", "S", "Backspace", "Delete", "Ctrl+F9"] },
    });
    render(<ContextMenuHost />);
    open(
      [
        { label: "Open", run: visit, keepOpen: true },
        { label: "Save", shortcutAction: "test.menuRow", run, keepOpen: true },
        { label: "Copy", shortcutAction: "test.menuRow", run, keepOpen: true },
      ],
      { title: "Chooser", numbers: true },
    );
    press("1");
    press("Enter");
    press(" ");
    expect(visit).toHaveBeenCalledTimes(3);
    press("ArrowDown");
    expect(screen.getByRole("menuitem", { name: /^Save/ })).toHaveFocus();
    expect(run).not.toHaveBeenCalled();
    press("s");
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    press("Delete");
    expect(run).not.toHaveBeenCalled();
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    press("Backspace");
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
    press("Backspace");
    press("Delete");
    expect(run).toHaveBeenCalledTimes(2);
    press("Escape");
    expect(run).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps first-letter jumps and skips rows filtered out by a query", () => {
    const run = vi.fn();
    const items = [{ label: "Open" }, { label: "Save", shortcutAction: "test.menuRow", run }];
    useKeymap.setState({ overrides: { "test.menuRow": ["S", "Ctrl+F9"] } });
    render(<ContextMenuHost />);
    open(items);
    press("s");
    expect(screen.getByRole("menuitem", { name: /^Save/ })).toHaveFocus();
    expect(run).not.toHaveBeenCalled();
    open(items, { title: "Chooser" });
    press("o");
    press("F9", { ctrlKey: true });
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { os: "windows", binding: "Ctrl+Alt+L", key: "ł", code: "KeyL", ctrlKey: true, modifierAltGraph: true },
    { os: "macos", binding: "Alt+A", key: "ą", code: "KeyA", ctrlKey: false, modifierAltGraph: false },
  ] as const)("leaves $key to the chooser on $os", ({ os, binding, key, ...init }) => {
    const run = vi.fn();
    usePlatform.setState({ os });
    useKeymap.setState({ overrides: { "test.menuRow": [binding] } });
    render(<ContextMenuHost />);
    open([{ label: "One" }, { label: key, shortcutAction: "test.menuRow", run }], { title: "Chooser" });
    press(key, { ...init, altKey: true });
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("Context menu selection", () => {
  it("leaves the caret in a field the chosen row focused instead of restoring the page selection", async () => {
    render(
      <>
        <p>quoted text</p>
        <textarea aria-label="composer" />
        <ContextMenuHost />
      </>,
    );
    const field = screen.getByRole("textbox", { name: "composer" });
    const range = document.createRange();
    range.selectNodeContents(screen.getByText("quoted text"));
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    act(() => showContextMenu({ x: 0, y: 0 }, [{ label: "Quote", run: () => field.focus() }]));
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("menuitem", { name: "Quote" }), { key: "Enter" });
      await Promise.resolve();
    });
    expect(field).toHaveFocus();
    expect(document.getSelection()!.toString()).toBe("");
  });
});

describe("Dialog deactivation", () => {
  it("closes popups but not modal dialogs when the app window loses focus", () => {
    vi.useFakeTimers();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      const popup = vi.fn();
      const modal = vi.fn();
      render(
        <>
          <Dialog open onClose={modal} title="Modal">
            <p>body</p>
          </Dialog>
          <Dialog open onClose={popup} position="top" aria-label="Popup">
            <p>body</p>
          </Dialog>
        </>,
      );
      fireEvent.blur(window);
      act(() => void vi.runAllTimers());
      expect(popup).toHaveBeenCalledTimes(1);
      expect(modal).not.toHaveBeenCalled();
    } finally {
      hasFocus.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("Dialog initial focus", () => {
  it("focuses the first control of the content, not the header close button", () => {
    render(
      <Dialog open onClose={() => {}} title="Configs" footer={<button>OK</button>}>
        <input aria-label="Name" />
      </Dialog>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
  });

  it("falls back to the footer when the content has no controls", () => {
    render(
      <Dialog open onClose={() => {}} title="Info" footer={<button>OK</button>}>
        <p>Nothing to edit</p>
      </Dialog>,
    );
    expect(document.activeElement).toBe(screen.getByText("OK"));
  });
});

describe("Menu action enablement", () => {
  it("returns focus to the element focused before a context menu opened", () => {
    render(
      <>
        <textarea aria-label="input" />
        <ContextMenuHost />
      </>,
    );
    const input = screen.getByRole("textbox", { name: "input" });
    input.focus();
    act(() => showContextMenu({ x: 0, y: 0 }, [{ label: "Paste", run: () => undefined }]));
    expect(screen.getByRole("menuitem", { name: /Paste/ })).toHaveFocus();
    act(() => hideContextMenu());
    expect(input).toHaveFocus();
  });

  it("keeps the text selection a context menu was opened on", async () => {
    render(
      <>
        <p>Selected text</p>
        <ContextMenuHost />
      </>,
    );
    // WebKit drops the page's selection whenever focus moves.
    const drop = () => document.getSelection()!.removeAllRanges();
    document.addEventListener("focusin", drop);
    try {
      const text = screen.getByText("Selected text").firstChild!;
      document.getSelection()!.setBaseAndExtent(text, 0, text, 8);
      act(() => showContextMenu({ x: 0, y: 0 }, [{ label: "Copy", run: () => undefined }]));
      expect(screen.getByRole("menuitem", { name: /Copy/ })).toHaveFocus();
      expect(document.getSelection()!.toString()).toBe("Selected");
      act(() => hideContextMenu());
      await act(async () => {});
      expect(document.getSelection()!.toString()).toBe("Selected");
    } finally {
      document.removeEventListener("focusin", drop);
      document.getSelection()!.removeAllRanges();
    }
  });

  it("keeps the text selection a context menu was opened on in a detached window's document", async () => {
    render(<ContextMenuHost />);
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    // WebKit drops the page's selection whenever focus moves.
    const drop = () => doc.getSelection()!.removeAllRanges();
    doc.addEventListener("focusin", drop);
    try {
      const p = doc.body.appendChild(doc.createElement("p"));
      p.textContent = "Selected text";
      doc.getSelection()!.setBaseAndExtent(p.firstChild!, 0, p.firstChild!, 8);
      const press = new MouseEvent("contextmenu", { bubbles: true });
      p.dispatchEvent(press);
      act(() => showContextMenu(press, [{ label: "Copy", run: () => undefined }]));
      expect(doc.getSelection()!.toString()).toBe("Selected");
      act(() => hideContextMenu());
      await act(async () => {});
      expect(doc.getSelection()!.toString()).toBe("Selected");
    } finally {
      act(() => hideContextMenu());
      frame.remove();
    }
  });

  it("runs an item's modifier action on ⌘-click (macOS) or Ctrl-click, and shows its hint", () => {
    const os = usePlatform.getState().os;
    try {
      for (const [platform, mod] of [
        ["macos", { metaKey: true }],
        ["linux", { ctrlKey: true }],
      ] as const) {
        usePlatform.setState({ os: platform });
        const run = vi.fn();
        const only = vi.fn();
        const items = [{ label: "frontend", run, runWithModifier: only, hint: "Only frontend" }];
        const { unmount } = render(<MenuList items={items} onDone={() => {}} />);
        const row = screen.getByRole("menuitem", { name: /frontend/ });
        expect(row).toHaveAttribute("title", "Only frontend");
        fireEvent.click(row);
        expect(run).toHaveBeenCalledTimes(1);
        fireEvent.click(row, mod);
        expect(only).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(1);
        unmount();
      }
    } finally {
      usePlatform.setState({ os });
    }
  });

  it("marks a row with a submenu by a chevron, or by ⋯ for the row's own actions", () => {
    const { container } = render(
      <MenuList
        items={[
          { label: "Plain", submenu: [{ label: "Child", run: () => undefined }] },
          { label: "Actions", submenuIcon: "more", submenu: [{ label: "Child", run: () => undefined }] },
        ]}
        onDone={() => {}}
      />,
    );
    const shape = (name: string) => render(<Icon name={name} size={14} />).container.querySelector("svg")!.innerHTML;
    const marks = Array.from(container.querySelectorAll("[data-menu-submenu-arrow] svg")).map((m) => m.innerHTML);
    expect(shape("more")).not.toBe(shape("chevron-right"));
    expect(marks).toEqual([shape("chevron-right"), shape("more")]);
  });

  it("opens the submenu of a ⋯ row from the dots only, not by hovering or clicking the row", () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const { container } = render(
        <MenuList
          items={[
            {
              label: "Device",
              performOnSelect: true,
              run,
              submenuIcon: "more",
              submenu: [{ label: "Pin", run: () => undefined }],
            },
            { label: "Plain", performOnSelect: true, run, submenu: [{ label: "Other", run: () => undefined }] },
          ]}
          onDone={() => {}}
        />,
      );
      const [device, plain] = screen.getAllByRole("menuitem");
      act(() => {
        fireEvent.pointerEnter(device!, { clientX: 5, clientY: 5 });
        vi.advanceTimersByTime(500);
      });
      expect(screen.queryByRole("menuitem", { name: "Pin" })).toBeNull();

      act(() => {
        fireEvent.pointerEnter(plain!, { clientX: 5, clientY: 20 });
        vi.advanceTimersByTime(500);
      });
      expect(screen.getByRole("menuitem", { name: "Other" })).toBeTruthy();

      expect(container.querySelector("[data-menu-submenu-more]")).toHaveAttribute("data-tooltip", "More Actions");
      fireEvent.click(container.querySelector("[data-menu-submenu-more]")!);
      expect(run).not.toHaveBeenCalled();
      expect(screen.getByRole("menuitem", { name: "Pin" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the hint of a ⋯ row as a tooltip, so no native title appears beside the dots' tooltip", () => {
    render(
      <MenuList
        items={[
          { label: "Device", hint: "UDID-1", submenuIcon: "more", submenu: [{ label: "Pin" }] },
          { label: "Plain", hint: "UDID-2", submenu: [{ label: "Other" }] },
        ]}
        onDone={() => {}}
      />,
    );
    const [device, plain] = screen.getAllByRole("menuitem");
    expect(device).toHaveAttribute("data-tooltip", "UDID-1");
    expect(device).not.toHaveAttribute("title");
    expect(plain).toHaveAttribute("title", "UDID-2");
  });

  it("runs a ⋯ row when its label is clicked", () => {
    const run = vi.fn();
    render(
      <MenuList
        items={[{ label: "Device", performOnSelect: true, run, submenuIcon: "more", submenu: [{ label: "Pin" }] }]}
        onDone={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /Device/ }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menuitem", { name: "Pin" })).toBeNull();
  });

  it("highlights the row under the pointer without moving focus", () => {
    render(
      <MenuList
        items={[
          { label: "Open", run: () => undefined },
          { label: "Save", run: () => undefined },
        ]}
        onDone={() => {}}
      />,
    );
    const open = screen.getByRole("menuitem", { name: "Open" });
    const save = screen.getByRole("menuitem", { name: "Save" });
    expect(open).toHaveFocus();
    expect(open.className).toContain(menuStyles.active);
    fireEvent.pointerEnter(save);
    expect(save.className).toContain(menuStyles.active);
    expect(open.className).not.toContain(menuStyles.active);
    expect(open).toHaveFocus();
  });

  it("keeps a right-click in a menu from reaching the components behind it", () => {
    const behind = vi.fn((e: { defaultPrevented: boolean }) => e.defaultPrevented);
    render(
      <div onContextMenu={(e) => behind(e)}>
        <MenuList items={[{ label: "Recent", run: () => undefined }]} onDone={() => {}} />
      </div>,
    );
    fireEvent.contextMenu(screen.getByRole("menuitem", { name: "Recent" }));
    expect(behind).toHaveReturnedWith(true);
  });

  it("reports a hovered row once and lets the keyboard continue from it", () => {
    const active: string[] = [];
    const item = (label: string) => ({ label, onActive: () => active.push(label), run: () => undefined });
    render(<MenuList items={[item("Open"), item("Save"), item("Close")]} onDone={() => {}} />);
    const save = screen.getByRole("menuitem", { name: "Save" });
    fireEvent.pointerEnter(save);
    fireEvent.mouseEnter(save);
    expect(active).toEqual(["Save"]);
    fireEvent.keyDown(save, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "Close" })).toHaveFocus();
    fireEvent.pointerLeave(save);
    fireEvent.pointerEnter(save, { clientX: 10, clientY: 10 });
    expect(active).toEqual(["Save", "Close", "Save"]);
  });

  it("keeps the row chosen with the keyboard while rows scroll under a resting pointer", () => {
    render(<MenuList items={["One", "Two", "Three", "Four"].map((label) => ({ label }))} onDone={() => {}} />);
    const row = (name: string) => screen.getByRole("menuitem", { name });
    const at = { clientX: 40, clientY: 20 };
    fireEvent.pointerEnter(row("One"), at);
    fireEvent.keyDown(row("One"), { key: "ArrowDown" });
    fireEvent.pointerLeave(row("One"), at);
    fireEvent.pointerEnter(row("Four"), at);
    fireEvent.pointerMove(row("Four"), at);
    expect(row("Two")).toHaveFocus();
    fireEvent.keyDown(row("Two"), { key: "ArrowDown" });
    expect(row("Three")).toHaveFocus();
    // It hovers again once it moves, though it stays on the row that scrolled under it.
    expect(row("Four")).toHaveAttribute("tabindex", "-1");
    fireEvent.pointerMove(row("Four"), { clientX: 41, clientY: 20 });
    expect(row("Four")).toHaveAttribute("tabindex", "0");
  });

  it("does not hover the row a menu opened by key shows under a resting pointer", () => {
    const at = { clientX: 40, clientY: 20 };
    fireEvent.pointerMove(document.body, at);
    fireEvent.keyDown(document.body, { key: "Enter" });
    render(<MenuList items={["One", "Two", "Three"].map((label) => ({ label }))} onDone={() => {}} />);
    const row = (name: string) => screen.getByRole("menuitem", { name });
    fireEvent.pointerEnter(row("Three"), at);
    fireEvent.pointerMove(row("Three"), at);
    expect(row("One")).toHaveFocus();
    expect(row("One")).toHaveAttribute("tabindex", "0");
    fireEvent.pointerMove(row("Three"), { clientX: 42, clientY: 20 });
    expect(row("Three")).toHaveAttribute("tabindex", "0");
  });

  it("does not hover the row a menu opened with under the pointer once a key was pressed", () => {
    render(<MenuList items={["One", "Two", "Three"].map((label) => ({ label }))} onDone={() => {}} />);
    const row = (name: string) => screen.getByRole("menuitem", { name });
    row("One").focus();
    fireEvent.keyDown(row("One"), { key: "Home" });
    fireEvent.pointerEnter(row("Three"), { clientX: 40, clientY: 20 });
    fireEvent.keyDown(row("One"), { key: "ArrowDown" });
    expect(row("Two")).toHaveFocus();
  });

  it.each(["enter submenu", "enter padding", "stop", "move away", "switch submenu", "unmount"])(
    "protects a diagonal submenu path until the pointer chooses to %s",
    (choice) => {
      vi.useFakeTimers();
      try {
        const onActive = vi.fn();
        const { unmount } = render(
          <MenuList
            items={[
              { label: "Parent", submenu: [{ label: "Child" }] },
              {
                label: "Sibling",
                onActive,
                submenu: choice === "switch submenu" ? [{ label: "Other child" }] : undefined,
              },
            ]}
            onDone={() => {}}
          />,
        );
        const parent = screen.getByRole("menuitem", { name: "Parent" });
        const sibling = screen.getByRole("menuitem", { name: "Sibling" });
        fireEvent.pointerEnter(parent, { clientX: 40, clientY: 20 });
        act(() => vi.advanceTimersByTime(120));
        const child = screen.getByRole("menuitem", { name: "Child" });
        vi.spyOn(child.closest("[data-popup]")!, "getBoundingClientRect").mockReturnValue({
          left: 182,
          right: 362,
          top: 6,
          bottom: 150,
          width: 180,
          height: 144,
          x: 182,
          y: 6,
          toJSON: () => ({}),
        });
        fireEvent.pointerMove(parent, { clientX: 50, clientY: 20 });
        fireEvent.pointerLeave(parent);
        fireEvent.pointerEnter(sibling, { clientX: 70.5, clientY: 35.5 });
        fireEvent.mouseLeave(parent);
        fireEvent.mouseEnter(sibling, { clientX: 70, clientY: 35 });
        act(() => vi.advanceTimersByTime(250));
        expect(parent).toHaveClass(menuStyles.active!);
        expect(parent).toHaveAttribute("aria-expanded", "true");
        expect(onActive).not.toHaveBeenCalled();
        fireEvent.pointerMove(sibling, { clientX: 100, clientY: 45 });
        act(() => vi.advanceTimersByTime(250));
        expect(parent).toHaveAttribute("aria-expanded", "true");

        if (choice === "unmount") {
          unmount();
          act(() => vi.advanceTimersByTime(500));
          expect(onActive).not.toHaveBeenCalled();
        } else if (choice === "enter submenu" || choice === "enter padding") {
          fireEvent.pointerLeave(sibling);
          fireEvent.pointerMove(document.body, { clientX: 181, clientY: 65 });
          if (choice === "enter padding") {
            fireEvent.pointerMove(child.closest("[data-popup]")!, { clientX: 184, clientY: 8 });
          } else {
            fireEvent.pointerEnter(child, { clientX: 190, clientY: 65 });
          }
          act(() => vi.advanceTimersByTime(500));
          expect(parent).toHaveClass(menuStyles.active!);
          expect(parent).toHaveAttribute("aria-expanded", "true");
          expect(onActive).not.toHaveBeenCalled();
        } else {
          if (choice === "move away") {
            fireEvent.pointerMove(sibling, { clientX: 60, clientY: 45 });
            expect(sibling).toHaveClass(menuStyles.active!);
            act(() => vi.advanceTimersByTime(200));
          } else {
            act(() => vi.advanceTimersByTime(50));
          }
          expect(parent).toHaveAttribute("aria-expanded", "false");
          expect(sibling).toHaveClass(menuStyles.active!);
          expect(onActive).toHaveBeenCalledTimes(1);
          if (choice === "switch submenu") expect(screen.getByText("Other child")).toBeInTheDocument();
        }
        unmount();
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    },
  );

  it("follows context changes after the menu opened", () => {
    const dispose = registerAction({ id: "test.menuWhen", title: "Needs Flag", when: "qaMenuFlag", run: () => {} });
    setContext("qaMenuFlag", false);
    render(<MenuList items={[{ kind: "action", action: "test.menuWhen" }]} onDone={() => {}} />);
    expect(screen.getByRole("menuitem", { name: /Needs Flag/ })).toHaveAttribute("aria-disabled", "true");
    act(() => setContext("qaMenuFlag", true));
    expect(screen.getByRole("menuitem", { name: /Needs Flag/ })).not.toHaveAttribute("aria-disabled", "true");
    dispose();
  });

  describe("numeric mnemonics", () => {
    const rows = (n: number) => [...Array(n)].map((_, i) => ({ label: `Row ${i + 1}`, run: () => {} }));

    it("numbers the selectable rows in display order and skips headers and disabled rows", () => {
      render(
        <MenuList
          numbers
          items={[
            { kind: "header", label: "Select In" },
            { label: "Project View", run: () => {} },
            { label: "Disabled", disabled: true, run: () => {} },
            ...rows(9),
          ]}
          onDone={() => {}}
        />,
      );
      const digit = (name: string) =>
        screen.getByRole("menuitem", { name }).querySelector("[data-menu-number]")?.getAttribute("data-menu-number") ??
        null;
      expect(digit("Project View")).toBe("1");
      // The disabled row keeps the column but gets no digit.
      expect(screen.getByRole("menuitem", { name: "Disabled" }).querySelector('[aria-hidden="true"]')).toBeTruthy();
      expect(digit("Disabled")).toBeNull();
      expect(digit("Row 1")).toBe("2");
      expect(digit("Row 8")).toBe("9");
      // IDEA caps numeric mnemonics at nine: the tenth row shows the column, unnumbered.
      expect(digit("Row 9")).toBeNull();
    });

    it("activates the row of a digit without running speed search", () => {
      const run = vi.fn();
      const done = vi.fn();
      render(
        <MenuList
          numbers
          items={[
            { label: "Project View", run: () => {} },
            { label: "Terminal", run },
          ]}
          onDone={done}
        />,
      );
      fireEvent.keyDown(screen.getByRole("menuitem", { name: "Terminal" }), { key: "2" });
      expect(run).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledTimes(1);
    });

    it("types a digit that numbers no row into the speed search", () => {
      const run = vi.fn();
      render(<MenuList numbers items={[{ label: "Project View", run }]} onDone={() => {}} />);
      fireEvent.keyDown(screen.getByRole("menuitem", { name: "Project View" }), { key: "5" });
      expect(run).not.toHaveBeenCalled();
      expect(screen.queryByRole("menuitem")).toBeNull();
      expect(screen.getByRole("menu")).toHaveFocus();
    });

    it("filters the rows by typed letters and runs the match on Enter", () => {
      const run = vi.fn();
      render(
        <MenuList
          numbers
          items={[
            { label: "Project View", run: () => {} },
            { label: "Terminal", run },
          ]}
          onDone={() => {}}
        />,
      );
      typeInMenu("term");
      expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).toEqual(["Terminal"]);
      expect(screen.getByRole("menuitem", { name: "Terminal" })).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: "Enter" });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it("hides the numbers while a query is typed, and types digits into it", () => {
      const java11 = vi.fn();
      render(
        <MenuList
          numbers
          items={[
            { label: "Java 11", run: java11 },
            { label: "Java 2", run: () => {} },
          ]}
          onDone={() => {}}
        />,
      );
      typeInMenu("java ");
      expect(document.querySelectorAll("[data-menu-number]")).toHaveLength(0);
      typeInMenu("2");
      expect(java11).not.toHaveBeenCalled();
      expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).toEqual(["Java 2"]);
    });

    it("does not number submenu rows", () => {
      render(
        <MenuList
          numbers
          items={[
            { label: "One", run: () => {} },
            { label: "Parent", submenu: [{ label: "Child", run: () => {} }] },
          ]}
          onDone={() => {}}
        />,
      );
      const menu = screen.getByRole("menu");
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      fireEvent.keyDown(menu, { key: "ArrowRight" });
      const submenu = document.querySelectorAll('[role="menu"]')[1]!;
      expect(submenu).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Child" })).toBeInTheDocument();
      expect(submenu.querySelectorAll("[data-menu-number]")).toHaveLength(0);
    });

    it("carries the option through the context menu store", () => {
      render(<ContextMenuHost />);
      act(() => showContextMenu({ x: 0, y: 0 }, rows(3), { numbers: true }));
      expect(screen.getByRole("menuitem", { name: "Row 1" })).toHaveFocus();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "3" });
      expect(useContextMenuStore.getState().menu).toBeNull();
      act(() => showContextMenu({ x: 0, y: 0 }, rows(3)));
      expect(document.querySelectorAll("[data-menu-number]")).toHaveLength(0);
      act(() => hideContextMenu());
    });
  });

  describe("speed search", () => {
    const rows = (...labels: string[]) => labels.map((label) => ({ label, run: () => {} }));
    const labels = () => screen.getAllByRole("menuitem").map((row) => row.textContent);
    const shownQuery = () => document.querySelector(`.${menuStyles.speedQuery}`)?.textContent;

    it("filters the rows as letters are typed, activates the first match and runs it on Enter", () => {
      const rename = vi.fn();
      const done = vi.fn();
      render(
        <MenuList
          items={[
            { label: "Checkout", run: () => {} },
            { label: "Rebase onto", run: () => {} },
            { label: "Rename…", run: rename },
            { label: "Delete", run: () => {} },
          ]}
          onDone={done}
        />,
      );
      typeInMenu("re");
      expect(labels()).toEqual(["Rebase onto", "Rename…"]);
      expect(screen.getByRole("menuitem", { name: "Rebase onto" })).toHaveFocus();
      typeInMenu("n");
      expect(labels()).toEqual(["Rename…"]);
      const row = screen.getByRole("menuitem", { name: "Rename…" });
      expect(row).toHaveFocus();
      expect(row).toHaveClass(menuStyles.active!);
      expect(Array.from(row.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual(["Ren"]);
      expect(shownQuery()).toBe("ren");
      fireEvent.keyDown(row, { key: "Enter" });
      expect(rename).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledTimes(1);
    });

    it("keeps the width it had when typing began until the query is cleared", () => {
      render(<MenuList items={rows("Open", "Save as a copy", "Close")} onDone={() => {}} />);
      const menu = screen.getByRole("menu");
      vi.spyOn(menu, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 90));
      typeInMenu("clo");
      expect(labels()).toEqual(["Close"]);
      expect(menu.style.minWidth).toBe("240px");
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(menu.style.minWidth).toBe("");
    });

    it("shows every row again as Backspace erases the query", () => {
      render(<MenuList items={rows("Open", "Save", "Close")} onDone={() => {}} />);
      typeInMenu("sa");
      expect(labels()).toEqual(["Save"]);
      fireEvent.keyDown(document.activeElement!, { key: "Backspace" });
      expect(labels()).toEqual(["Save", "Close"]);
      fireEvent.keyDown(document.activeElement!, { key: "Backspace" });
      expect(labels()).toEqual(["Open", "Save", "Close"]);
      expect(document.querySelector(`.${menuStyles.speedSearch}`)).toBeNull();
    });

    it("erases the whole query on ⌘⌫ and its last word on ⌥⌫", () => {
      render(<MenuList items={rows("Push to origin", "Pull")} onDone={() => {}} />);
      typeInMenu("push to");
      expect(labels()).toEqual(["Push to origin"]);
      fireEvent.keyDown(document.activeElement!, { key: "Backspace", altKey: true });
      expect(labels()).toEqual(["Push to origin"]);
      expect(shownQuery()).toBe("push ");
      fireEvent.keyDown(document.activeElement!, { key: "Backspace", metaKey: true });
      expect(labels()).toEqual(["Push to origin", "Pull"]);
    });

    it("types a space into a query, but runs the active row on a space with none", () => {
      const run = vi.fn();
      render(<MenuList items={[...rows("Open File", "Open"), { label: "Save", run }]} onDone={() => {}} />);
      typeInMenu("open f");
      expect(labels()).toEqual(["Open File"]);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      fireEvent.keyDown(document.activeElement!, { key: "End" });
      fireEvent.keyDown(document.activeElement!, { key: " " });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it("clears the query on Escape without closing the menu, and closes on the next Escape", () => {
      const onClose = vi.fn();
      render(<Menu open onClose={onClose} anchor={{ x: 0, y: 0 }} items={rows("Open", "Save", "Close")} />);
      typeInMenu("sa");
      expect(labels()).toEqual(["Save"]);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      expect(labels()).toEqual(["Open", "Save", "Close"]);
      expect(screen.getByRole("menuitem", { name: "Open" })).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("keeps focus in the menu when nothing matches, and Backspace brings the rows back", () => {
      render(<MenuList items={rows("Open", "Save")} onDone={() => {}} />);
      typeInMenu("sx");
      const menu = screen.getByRole("menu");
      expect(screen.queryByRole("menuitem")).toBeNull();
      expect(menu).toHaveFocus();
      expect(screen.getByRole("status")).toHaveClass(speedSearchStyles.noMatch!);
      fireEvent.keyDown(menu, { key: "Backspace" });
      expect(labels()).toEqual(["Save"]);
      expect(screen.getByRole("menuitem", { name: "Save" })).toHaveFocus();
    });

    it("hides separators and headers while filtering, and keeps disabled matches unselectable", () => {
      render(
        <MenuList
          items={[
            { kind: "header", label: "Recent" },
            { label: "Stash", disabled: true },
            { kind: "separator" },
            { label: "Unstash", run: () => {} },
          ]}
          onDone={() => {}}
        />,
      );
      typeInMenu("st");
      expect(screen.queryByRole("separator")).toBeNull();
      expect(screen.queryByText("Recent")).toBeNull();
      expect(labels()).toEqual(["Stash", "Unstash"]);
      expect(screen.getByRole("menuitem", { name: "Unstash" })).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(screen.getByRole("menuitem", { name: "Unstash" })).toHaveFocus();
    });

    it("opens the submenu of a filtered row with Right Arrow, and filters the submenu on its own", () => {
      render(
        <MenuList
          items={[
            { label: "main", submenu: rows("Checkout") },
            { label: "develop", submenu: rows("Checkout", "Rename…", "Delete") },
          ]}
          onDone={() => {}}
        />,
      );
      typeInMenu("dev");
      fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
      const submenu = screen.getAllByRole("menu")[1]!;
      expect(within(submenu).getByRole("menuitem", { name: "Checkout" })).toHaveFocus();
      typeInMenu("ren");
      expect(
        within(submenu)
          .getAllByRole("menuitem")
          .map((row) => row.textContent),
      ).toEqual(["Rename…"]);
      expect(within(screen.getAllByRole("menu")[0]!).getAllByRole("menuitem")).toHaveLength(1);
      // An empty submenu query leaves the parent's query alone.
      fireEvent.keyDown(document.activeElement!, { key: "Backspace", metaKey: true });
      fireEvent.keyDown(document.activeElement!, { key: "Backspace" });
      expect(screen.getAllByRole("menu")).toHaveLength(2);
      expect(within(screen.getAllByRole("menu")[0]!).getAllByRole("menuitem")).toHaveLength(1);
    });

    it("takes letters typed with ⌥ on macOS and AltGr elsewhere, but not Ctrl+Alt shortcuts", () => {
      const os = usePlatform.getState().os;
      try {
        usePlatform.setState({ os: "macos" });
        const { unmount } = render(<MenuList items={rows("Mąka", "Mleko")} onDone={() => {}} />);
        typeInMenu("m");
        fireEvent.keyDown(document.activeElement!, { key: "ą", code: "KeyA", altKey: true });
        expect(labels()).toEqual(["Mąka"]);
        fireEvent.keyDown(document.activeElement!, { key: "Backspace", altKey: true });
        expect(labels()).toEqual(["Mąka", "Mleko"]);
        unmount();

        usePlatform.setState({ os: "windows" });
        render(<MenuList items={rows("Łódź", "Lublin")} onDone={() => {}} />);
        const altGr = { ctrlKey: true, altKey: true, modifierAltGraph: true };
        fireEvent.keyDown(document.activeElement!, { key: "l", code: "KeyL", ctrlKey: true, altKey: true });
        expect(labels()).toEqual(["Łódź", "Lublin"]);
        fireEvent.keyDown(document.activeElement!, { key: "ł", code: "KeyL", ...altGr });
        expect(labels()).toEqual(["Łódź"]);
        fireEvent.keyDown(document.activeElement!, { key: "Backspace", ctrlKey: true });
        expect(labels()).toEqual(["Łódź", "Lublin"]);
      } finally {
        usePlatform.setState({ os });
      }
    });

    it("returns to the row active before typing when the query is cleared", () => {
      const active: string[] = [];
      const item = (label: string) => ({ label, onActive: () => active.push(label), run: () => {} });
      render(<MenuList items={[item("Light"), item("Dark"), item("High Contrast")]} onDone={() => {}} />);
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      typeInMenu("con");
      expect(active).toEqual(["Dark", "High Contrast"]);
      typeInMenu("x");
      expect(screen.getByRole("menu")).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.getByRole("menuitem", { name: "Dark" })).toHaveFocus();
      expect(active).toEqual(["Dark", "High Contrast", "Dark"]);
    });

    it("jumps by letter in a plain context menu, and filters a numbered one", () => {
      render(<ContextMenuHost />);
      act(() => showContextMenu({ x: 0, y: 0 }, rows("Open", "Save", "Close")));
      fireEvent.keyDown(document.activeElement!, { key: "c" });
      expect(labels()).toEqual(["Open", "Save", "Close"]);
      expect(screen.getByRole("menuitem", { name: "Close" })).toHaveFocus();
      act(() => showContextMenu({ x: 0, y: 0 }, rows("Open", "Save", "Close"), { numbers: true }));
      typeInMenu("sa");
      expect(labels()).toEqual(["Save"]);
      act(() => hideContextMenu());
    });

    it("keeps a context menu's title while filtering, and clears the query on Escape without closing", () => {
      render(<ContextMenuHost />);
      act(() => showContextMenu({ x: 0, y: 0 }, rows("Open", "Save", "Close"), { title: "Branch 'develop'" }));
      typeInMenu("sa");
      expect(labels()).toEqual(["Save"]);
      expect(screen.getByText("Branch 'develop'")).toBeInTheDocument();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useContextMenuStore.getState().menu).not.toBeNull();
      expect(labels()).toEqual(["Open", "Save", "Close"]);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useContextMenuStore.getState().menu).toBeNull();
    });

    it("erases the last word on Ctrl+⌫, letters beyond ASCII included", () => {
      render(<MenuList items={rows("Stare Łódź", "Stare Miasto")} onDone={() => {}} />);
      typeInMenu("stare łódź");
      expect(labels()).toEqual(["Stare Łódź"]);
      fireEvent.keyDown(document.activeElement!, { key: "Backspace", ctrlKey: true });
      expect(shownQuery()).toBe("stare ");
      expect(labels()).toEqual(["Stare Łódź", "Stare Miasto"]);
    });

    it("highlights matches on both sides of a label that keeps its end visible", () => {
      render(
        <MenuList
          items={[{ label: "feature/very-long-branch-name-for-release", preserveLabelEnd: true, run: () => {} }]}
          onDone={() => {}}
        />,
      );
      typeInMenu("name-for");
      const row = screen.getByRole("menuitem");
      const marks = (part: string) => Array.from(row.querySelectorAll(`.${part} mark`), (mark) => mark.textContent);
      expect(marks(menuStyles.labelStart!)).toEqual(["name"]);
      expect(marks(menuStyles.labelEnd!)).toEqual(["-for"]);
    });

    describe("with the global keymap", () => {
      const initial = useKeymap.getState();
      const os = usePlatform.getState().os;
      afterEach(() => {
        useKeymap.setState(initial);
        usePlatform.setState({ os });
      });

      it("types an AltGr character instead of running the Ctrl+Alt shortcut on its key", () => {
        usePlatform.setState({ os: "windows" });
        const reformat = vi.fn();
        useKeymap.setState({ preset: "intellij-windows", overrides: { "test.reformat": ["Ctrl+Alt+L"] } });
        const dispose = [
          registerAction({ id: "test.reformat", title: "Reformat", run: reformat }),
          installKeyboardDispatcher(),
        ];
        try {
          render(<MenuList items={rows("Łódź", "Lublin")} onDone={() => {}} />);
          const keys = { code: "KeyL", ctrlKey: true, altKey: true };
          fireEvent.keyDown(document.activeElement!, { key: "ł", ...keys, modifierAltGraph: true });
          expect(reformat).not.toHaveBeenCalled();
          expect(labels()).toEqual(["Łódź"]);
          // Ctrl+Alt+L typing no character stays the shortcut.
          fireEvent.keyDown(document.activeElement!, { key: "l", ...keys });
          expect(reformat).toHaveBeenCalledTimes(1);
        } finally {
          dispose.forEach((release) => release());
        }
      });

      it("types a ⌥ character on macOS instead of running the ⌥ shortcut on its key", () => {
        usePlatform.setState({ os: "macos" });
        const action = vi.fn();
        useKeymap.setState({ preset: "intellij-macos", overrides: { "test.optionA": ["Alt+A"] } });
        const dispose = [
          registerAction({ id: "test.optionA", title: "Option A", run: action }),
          installKeyboardDispatcher(),
        ];
        try {
          render(<MenuList items={rows("Mąka", "Mleko")} onDone={() => {}} />);
          typeInMenu("m");
          fireEvent.keyDown(document.activeElement!, { key: "ą", code: "KeyA", altKey: true });
          expect(action).not.toHaveBeenCalled();
          expect(labels()).toEqual(["Mąka"]);
        } finally {
          dispose.forEach((release) => release());
        }
      });

      it("keeps Backspace from the view behind while a query is typed", () => {
        const drop = vi.fn();
        useKeymap.setState({ preset: "intellij-macos", overrides: { "test.drop": ["Backspace"] } });
        const dispose = [registerAction({ id: "test.drop", title: "Drop", run: drop }), installKeyboardDispatcher()];
        try {
          render(<MenuList items={rows("Open", "Save")} onDone={() => {}} />);
          typeInMenu("sa");
          fireEvent.keyDown(document.activeElement!, { key: "Backspace" });
          fireEvent.keyDown(document.activeElement!, { key: "Backspace" });
          expect(drop).not.toHaveBeenCalled();
          expect(labels()).toEqual(["Open", "Save"]);
          // Without a query the key reaches the keymap again.
          fireEvent.keyDown(document.activeElement!, { key: "Backspace" });
          expect(drop).toHaveBeenCalledTimes(1);
        } finally {
          dispose.forEach((release) => release());
        }
      });
    });

    it("moves to the next row starting with a typed letter when turned off", () => {
      render(<MenuList speedSearch={false} items={rows("Open", "Save", "Close")} onDone={() => {}} />);
      fireEvent.keyDown(document.activeElement!, { key: "c" });
      expect(labels()).toEqual(["Open", "Save", "Close"]);
      expect(screen.getByRole("menuitem", { name: "Close" })).toHaveFocus();
    });
  });

  describe("a context menu opened by the right button's press", () => {
    const open = (items: Parameters<typeof showContextMenu>[1]) => {
      render(<ContextMenuHost />);
      fireEvent.mouseDown(document.body, { button: 2, clientX: 10, clientY: 10 });
      act(() => showContextMenu({ clientX: 10, clientY: 10 }, items));
    };
    afterEach(() => act(() => hideContextMenu()));

    it("runs the row the button is released over after dragging onto it", () => {
      const run = vi.fn();
      open([
        { label: "Annotate", run },
        { label: "Disabled", disabled: true, run },
      ]);
      fireEvent.mouseUp(screen.getByRole("menuitem", { name: "Disabled" }), { button: 2, clientX: 40, clientY: 50 });
      expect(run).not.toHaveBeenCalled();
      expect(useContextMenuStore.getState().menu).not.toBeNull();
    });

    it("runs an enabled row released over", () => {
      const run = vi.fn();
      open([{ label: "Annotate", run }]);
      fireEvent.mouseUp(screen.getByRole("menuitem", { name: "Annotate" }), { button: 2, clientX: 40, clientY: 30 });
      expect(run).toHaveBeenCalledTimes(1);
      expect(useContextMenuStore.getState().menu).toBeNull();
    });

    it("stays open after a plain right-click, and closes on a release outside after dragging", () => {
      const run = vi.fn();
      open([{ label: "Annotate", run }]);
      fireEvent.mouseUp(screen.getByRole("menuitem", { name: "Annotate" }), { button: 2, clientX: 11, clientY: 10 });
      expect(useContextMenuStore.getState().menu).not.toBeNull();
      act(() => hideContextMenu());
      open([{ label: "Annotate", run }]);
      fireEvent.mouseUp(document.body, { button: 2, clientX: 300, clientY: 300 });
      expect(run).not.toHaveBeenCalled();
      expect(useContextMenuStore.getState().menu).toBeNull();
    });
  });
});
