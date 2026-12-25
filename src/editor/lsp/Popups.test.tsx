import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { Location } from "@/bindings";
import { registerAction } from "@/platform/actions";
import {
  DEFAULT_DOCUMENTATION_SETTINGS,
  DOCUMENTATION_SETTINGS_KEY,
  useDocumentationSettings,
} from "@/platform/documentationSettings";
import { tx, useI18n } from "@/platform/i18n";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import * as openUrl from "@/platform/openUrl";
import * as clipboard from "@/platform/clipboard";
import { usePlatform } from "@/platform/platformInfo";
import "./semantic/kotlin";

const openFile = vi.fn(async () => undefined);
const show = vi.fn();
vi.mock("@/workbench/contributions", async (orig) => {
  const actual = await orig<typeof import("@/workbench/contributions")>();
  return {
    ...actual,
    editorService: () => ({ openFile }),
    maybeEditorService: () => ({ openFile }),
    toolWindowService: () => ({ show, hide: vi.fn(), toggle: vi.fn(), isVisible: () => false }),
  };
});

const { LspPopups, DocumentationWindow } = await import("./Popups");
const { closePopup, focusPopup, openPopup, updatePopup, useLspPopup } = await import("./popupStore");
const { useDocWindow, useDocWindowOptions, hoverDoc, pushHistory, stepHistory, hoverCandidates, setDocWindowPinned } =
  await import("./docs");
const { mountHoverDoc } = await import("./DocView");
const { hoverSource } = await import("./hover");
import type { ListPopupItem, ListPreview, LspPopup } from "./popupStore";
import popupStyles from "@/ui/Popup.module.css";
import { registerImportsOnPasteActions } from "./importsOnPaste";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { CONTRIBUTED_HOVER, type ContributedHover } from "@/editor/api";

const loc = (path: string, line: number): Location => ({
  path,
  range: { start: { line, col: 4 }, end: { line, col: 7 } },
});

afterEach(() => {
  act(() => {
    closePopup();
    setDocWindowPinned(false);
    useDocWindow.setState({ entries: [], index: 0, themeClasses: "" });
    useDocumentationSettings.setState(DEFAULT_DOCUMENTATION_SETTINGS, true);
  });
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("imports on paste dialog", () => {
  it("checks all imports by default and applies only the selected ones through its action", () => {
    const dispose = registerImportsOnPasteActions();
    const onApply = vi.fn();
    openPopup({
      kind: "importsOnPaste",
      imports: [
        { title: "Import java.util.List", choice: null },
        { title: "Import java.util.Map", choice: null },
      ],
      onApply,
      onClose: vi.fn(),
    });
    render(<LspPopups />);
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    boxes.forEach((box) => expect(box).toBeChecked());
    fireEvent.click(boxes[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Add Imports" }));
    expect(onApply).toHaveBeenCalledWith([0]);
    fireEvent.click(boxes[0]!);
    expect(screen.getByRole("button", { name: "Add Imports" })).toBeDisabled();
    dispose();
  });

  it("leaves the candidates of an ambiguous name to the user, one at a time", () => {
    const dispose = registerImportsOnPasteActions();
    const onApply = vi.fn();
    openPopup({
      kind: "importsOnPaste",
      imports: [
        { title: "Import java.util.Map", choice: null },
        { title: "Import java.awt.List", choice: 0 },
        { title: "Import java.util.List", choice: 0 },
      ],
      onApply,
      onClose: vi.fn(),
    });
    render(<LspPopups />);
    const boxes = screen.getAllByRole("checkbox");
    const checked = () => boxes.map((box) => (box as HTMLInputElement).checked);
    expect(checked()).toEqual([true, false, false]);
    fireEvent.click(boxes[1]!);
    fireEvent.click(boxes[2]!);
    expect(checked()).toEqual([true, false, true]);
    fireEvent.click(screen.getByRole("button", { name: "Add Imports" }));
    expect(onApply).toHaveBeenCalledWith([0, 2]);
    dispose();
  });

  it("Cancel dismisses the dialog without applying imports", () => {
    const onClose = vi.fn();
    const onApply = vi.fn();
    openPopup({
      kind: "importsOnPaste",
      imports: [{ title: "Import java.util.List", choice: null }],
      onApply,
      onClose,
    });
    render(<LspPopups />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onApply).not.toHaveBeenCalled();
    expect(useLspPopup.getState().popup).toBeNull();
  });
});

describe("list popup", () => {
  it("shows no header row for an untitled list", () => {
    openPopup({
      kind: "list",
      anchor: { x: 0, y: 0 },
      title: "",
      compact: true,
      items: [{ id: "a", label: "CK", run: vi.fn() }],
    });
    const { container } = render(<LspPopups />);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["CK"]);
    expect(container.ownerDocument.querySelector("[class*=listHeader]")).toBeNull();
  });

  it("numbers rows 1-9 and runs a row by its number", () => {
    const run = vi.fn();
    openPopup({
      kind: "list",
      anchor: { x: 0, y: 0 },
      title: "Refactor This",
      numbered: true,
      items: [
        { id: "a", label: "Rename…", run: vi.fn() },
        { id: "b", label: "Inline…", run },
      ],
    });
    render(<LspPopups />);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["1Rename…", "2Inline…"]);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "2" });
    expect(run).toHaveBeenCalledOnce();
    expect(useLspPopup.getState().popup).toBeNull();
  });

  it("opens a row's → menu with the right arrow and runs its items", () => {
    const disable = vi.fn();
    const fix = vi.fn();
    openPopup({
      kind: "list",
      anchor: { x: 0, y: 0 },
      title: "Intentions",
      items: [
        {
          id: "fix",
          label: "Typo: Change to…",
          run: fix,
          submenu: [
            { label: "Edit inspection profile setting", run: vi.fn() },
            { label: "Disable inspection", run: disable },
          ],
        },
      ],
    });
    render(<LspPopups />);
    expect(screen.getByRole("button", { name: "Typo: Change to… options" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowRight" });
    const menu = screen.getByRole("menu", { name: "Typo: Change to…" });
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual([
      "Edit inspection profile setting",
      "Disable inspection",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Disable inspection" }));
    expect(disable).toHaveBeenCalledOnce();
    expect(fix).not.toHaveBeenCalled();
    expect(useLspPopup.getState().popup).toBeNull();
  });

  it("reports the selected row and cleans up on close", () => {
    const onActive = [vi.fn(), vi.fn()];
    const onClose = vi.fn();
    openPopup({
      kind: "list",
      anchor: { x: 0, y: 0 },
      title: "Expressions",
      items: onActive.map((fn, i) => ({ id: `${i}`, label: `e${i}`, run: vi.fn(), onActive: fn })),
      onClose,
    });
    render(<LspPopups />);
    expect(onActive[0]).toHaveBeenCalledOnce();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowDown" });
    expect(onActive[1]).toHaveBeenCalledOnce();
    act(() => closePopup());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the chosen intention when a quick-fix section arrives ahead of it", () => {
    const local = ["Extract variable", "Inline value"].map((label) => ({
      id: label,
      label,
      section: { id: "intentions" },
      run: vi.fn(),
    }));
    openPopup({ kind: "list", title: "Intentions", anchor: { x: 0, y: 0 }, items: local, busy: true });
    render(<LspPopups />);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: "Inline value", selected: true })).toBeVisible();

    const runFix = vi.fn();
    act(() =>
      updatePopup("list", {
        busy: false,
        items: [{ id: "fix", label: "Correct type", section: { id: "quick-fixes" }, run: runFix }, ...local],
      }),
    );
    expect(screen.getByRole("option", { name: "Inline value", selected: true })).toBeVisible();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    expect(local[1]!.run).toHaveBeenCalledOnce();
    expect(runFix).not.toHaveBeenCalled();
  });

  it("focuses the rows, not the header's pin button, when it opens", () => {
    openPopup({
      kind: "list",
      anchor: { x: 0, y: 0 },
      title: "Choose Declaration of foo (2 found)",
      items: [
        { id: "a", label: "foo", run: vi.fn() },
        { id: "b", label: "foo", run: vi.fn() },
      ],
      pin: { label: "Open in Find Tool Window", run: vi.fn() },
    });
    render(<LspPopups />);
    expect(document.activeElement).toBe(screen.getByRole("listbox"));
  });

  it("resizes target choosers by their edges and corner within bounds and remembers the size", () => {
    const items = [
      {
        id: "0",
        label: "OrderServiceImpl",
        target: { container: null, path: "src/main/java/com/acme/orders/OrderServiceImpl.java:10" },
        run: vi.fn(),
      },
      {
        id: "1",
        label: "CachedOrderService",
        target: { container: null, path: "src/main/java/com/acme/orders/CachedOrderService.java:12" },
        run: vi.fn(),
      },
    ];
    openPopup({
      kind: "list",
      anchor: { x: 40, y: 40 },
      title: "Choose Implementation of OrderService (2 found)",
      targetKind: "implementation",
      items,
    });
    render(<LspPopups />);
    const popup = screen.getByRole("dialog", { name: "Choose Implementation of OrderService (2 found)" });
    // Before resizing, the popup keeps its default CSS variable width and has no data-resized attribute.
    expect(popup.hasAttribute("data-resized")).toBe(false);
    expect(popup.style.width).toBe("");
    expect(popup.style.getPropertyValue("--list-width")).toMatch(/^\d+px$/);

    popup.getBoundingClientRect = () =>
      new DOMRect(40, 40, parseFloat(popup.style.width) || 600, parseFloat(popup.style.height) || 320);

    const drag = (handle: Element, dx: number, dy: number) => {
      fireEvent.pointerDown(handle, { button: 0, clientX: 0, clientY: 0 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: dx, clientY: dy });
      fireEvent.pointerUp(window);
      return [popup.style.width, popup.style.height];
    };

    // Corner resize grows beyond the 720px default cap.
    expect(drag(screen.getByRole("separator", { name: "Resize" }), 240, 160)).toEqual(["840px", "480px"]);
    expect(popup.hasAttribute("data-resized")).toBe(true);
    // Right edge changes width only; bottom edge changes height only.
    expect(drag(popup.querySelector(`.${popupStyles.resizeRight}`)!, -40, 90)).toEqual(["800px", "480px"]);
    expect(drag(popup.querySelector(`.${popupStyles.resizeBottom}`)!, 90, -60)).toEqual(["800px", "420px"]);
    expect(JSON.parse(localStorage.getItem("openidea.lsp.targetPopupSize.implementation")!)).toEqual({
      w: 800,
      h: 420,
    });

    // Clamps to minimum bounds when shrunk past them.
    expect(drag(screen.getByRole("separator", { name: "Resize" }), -2000, -2000)).toEqual(["280px", "76px"]);
    expect(JSON.parse(localStorage.getItem("openidea.lsp.targetPopupSize.implementation")!)).toEqual({ w: 280, h: 76 });

    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    expect(items[1]!.run).toHaveBeenCalledOnce();

    // Another chooser has its own remembered size.
    localStorage.setItem("openidea.lsp.targetPopupSize.declaration", JSON.stringify({ w: 860, h: 500 }));
    act(() =>
      openPopup({
        kind: "list",
        anchor: { x: 40, y: 40 },
        title: "Choose Declaration of OrderService (2 found)",
        items,
      }),
    );
    const reopened = screen.getByRole("dialog", { name: "Choose Declaration of OrderService (2 found)" });
    expect([reopened.style.width, reopened.style.height]).toEqual(["860px", "500px"]);
    expect(reopened.hasAttribute("data-resized")).toBe(true);
  });

  it("clamps oversized remembered target chooser sizes to the window and ignores corrupt storage", () => {
    const items = [{ id: "0", label: "A", target: { container: null, path: "src/A.java:1" }, run: vi.fn() }];
    localStorage.setItem("openidea.lsp.targetPopupSize.declaration", JSON.stringify({ w: 9999, h: 9999 }));
    openPopup({ kind: "list", anchor: { x: 20, y: 20 }, title: "Choose Declaration", items });
    render(<LspPopups />);
    const clamped = screen.getByRole("dialog", { name: "Choose Declaration" });
    expect([clamped.style.width, clamped.style.height]).toEqual([
      `${window.innerWidth - 12}px`,
      `${window.innerHeight - 12}px`,
    ]);

    for (const bad of ["{bad json", JSON.stringify({ w: -10, h: 200 }), JSON.stringify({ w: "wide", h: 200 })]) {
      localStorage.setItem("openidea.lsp.targetPopupSize.declaration", bad);
      act(() => openPopup({ kind: "list", anchor: { x: 20, y: 20 }, title: "Choose Declaration", items }));
      const popup = screen.getByRole("dialog", { name: "Choose Declaration" });
      expect(popup.hasAttribute("data-resized")).toBe(false);
      expect(popup.style.width).toBe("");
    }
  });

  it("leaves non-target list popups non-resizable and keeps Copy Path independent of target chooser size", () => {
    localStorage.setItem("openidea.lsp.targetPopupSize.declaration", JSON.stringify({ w: 900, h: 500 }));
    openPopup({
      kind: "list",
      anchor: { x: 0, y: 0 },
      title: "Refactor This",
      compact: true,
      items: [{ id: "a", label: "Rename…", run: vi.fn() }],
    });
    render(<LspPopups />);
    const refactor = screen.getByRole("dialog", { name: "Refactor This" });
    expect(screen.queryByRole("separator", { name: "Resize" })).toBeNull();
    expect(refactor.hasAttribute("data-resized")).toBe(false);

    act(() =>
      openPopup({
        kind: "list",
        anchor: { x: 0, y: 0 },
        title: "Copy Path/Reference…",
        layout: "copyPath",
        items: [{ id: "a", label: "Absolute Path", preview: "/p/A.java", run: vi.fn() }],
      }),
    );
    const copyPath = screen.getByRole("dialog", { name: "Copy Path/Reference…" });
    expect(screen.getByRole("separator", { name: "Resize" })).toBeInTheDocument();
    expect(copyPath.hasAttribute("data-resized")).toBe(false);
    copyPath.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 80, clientY: 40 });
    fireEvent.pointerUp(window);
    expect(JSON.parse(localStorage.getItem("openidea.lsp.targetPopupSize.declaration")!)).toEqual({ w: 900, h: 500 });
  });

  it("pins the results elsewhere from the header button", () => {
    const pin = vi.fn();
    openPopup({
      kind: "list",
      anchor: { x: 0, y: 0 },
      title: "Choose Declaration of foo (2 found)",
      items: [{ id: "a", label: "foo", run: vi.fn() }],
      pin: { label: "Open in Find Tool Window", run: pin },
    });
    render(<LspPopups />);
    fireEvent.click(screen.getByRole("button", { name: "Open in Find Tool Window" }));
    expect(pin).toHaveBeenCalledOnce();
    expect(useLspPopup.getState().popup).toBeNull();
  });

  it("shows the selected row's preview, fetched lazily", async () => {
    vi.useFakeTimers();
    try {
      const preview = vi.fn(async () => ({
        kind: "diff" as const,
        lines: [{ kind: "added" as const, text: "let x = 1;" }],
      }));
      openPopup({
        kind: "list",
        anchor: { x: 0, y: 0 },
        title: "Intentions",
        items: [{ id: "a", label: "Introduce local variable", run: vi.fn() }],
        preview,
      });
      render(<LspPopups />);
      expect(preview).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(preview).toHaveBeenCalledOnce();
      expect(screen.getByLabelText("Preview").textContent).toBe("let x = 1;");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("preview panel while moving between rows", () => {
    const UNAVAILABLE = "Preview isn't available for this action";
    const row = (id: string) => ({ id, label: `Action ${id}`, run: vi.fn() });
    const text = (value: string): ListPreview => ({ kind: "text", text: value });
    const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const move = (key: "ArrowDown" | "ArrowUp") => fireEvent.keyDown(screen.getByRole("listbox"), { key });
    const panel = () => screen.queryByRole("region", { name: "Preview" });
    const width = () => screen.getByRole("dialog", { name: "Intentions" }).style.width;
    const open = (popup: Partial<Extract<LspPopup, { kind: "list" }>>) => {
      openPopup({
        kind: "list",
        anchor: { x: 0, y: 0 },
        title: "Intentions",
        items: [row("a"), row("b")],
        hasPreview: (item) => !item.id.startsWith("local"),
        ...popup,
      });
      render(<LspPopups />);
    };

    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("keeps the previous preview and the width until the next preview is ready", async () => {
      open({ preview: async (item) => text(`preview ${item.id}`) });
      const opened = width();
      await tick(200);
      expect(panel()).toHaveTextContent("preview a");
      expect(panel()).not.toHaveAttribute("aria-busy");

      move("ArrowDown");
      expect(panel()).toHaveTextContent("preview a");
      expect(panel()).toHaveAttribute("aria-busy", "true");
      expect(width()).toBe(opened);
      await tick(200);
      expect(panel()).toHaveTextContent("preview b");
      expect(panel()).not.toHaveAttribute("aria-busy");
      expect(width()).toBe(opened);
    });

    it("shows a loading hint over the previous preview only when the next one is slow", async () => {
      open({ preview: (item) => (item.id === "a" ? Promise.resolve(text("preview a")) : new Promise(() => {})) });
      await tick(200);
      move("ArrowDown");
      await tick(200);
      expect(screen.queryByRole("status")).toBeNull();
      await tick(500);
      expect(screen.getByRole("status", { name: "Loading preview…" })).toBeInTheDocument();
      expect(panel()).toHaveTextContent("preview a");
    });

    it("shows no empty panel while the first preview loads", async () => {
      open({ preview: () => new Promise(() => {}) });
      await tick(200);
      expect(panel()).toBeNull();
      await tick(500);
      expect(panel()).toContainElement(screen.getByRole("status", { name: "Loading preview…" }));
    });

    it("never opens the panel for rows without a preview", async () => {
      const preview = vi.fn(async () => text("preview"));
      open({ items: [row("local1"), row("local2")], preview });
      const closed = width();
      await tick(200);
      move("ArrowDown");
      expect(panel()).toBeNull();
      await tick(200);
      expect(panel()).toBeNull();
      expect(width()).toBe(closed);
      expect(preview).not.toHaveBeenCalled();
    });

    it("keeps the open panel on a row without a preview and says so", async () => {
      open({ items: [row("a"), row("local")], preview: async () => text("preview a") });
      const opened = width();
      await tick(200);
      move("ArrowDown");
      expect(panel()).toHaveTextContent(UNAVAILABLE);
      expect(panel()).not.toHaveAttribute("aria-busy");
      expect(width()).toBe(opened);
      fireEvent.keyDown(screen.getByRole("listbox"), { key: "z" });
      expect(panel()).toBeNull();
      expect(width()).toBe(opened);
    });

    it("shows a row's preview again at once, without asking for it twice", async () => {
      const preview = vi.fn(async (item: ListPopupItem) => text(`preview ${item.id}`));
      open({ preview });
      await tick(200);
      move("ArrowDown");
      await tick(200);
      move("ArrowUp");
      expect(panel()).toHaveTextContent("preview a");
      expect(panel()).not.toHaveAttribute("aria-busy");
      await tick(200);
      expect(preview).toHaveBeenCalledTimes(2);
    });

    it("ignores a late answer for a row already left", async () => {
      const answers = new Map<string, (preview: ListPreview) => void>();
      const signals = new Map<string, AbortSignal>();
      open({
        preview: (item, signal) => {
          signals.set(item.id, signal);
          return new Promise((resolve) => answers.set(item.id, resolve));
        },
      });
      await tick(200);
      move("ArrowDown");
      expect(signals.get("a")!.aborted).toBe(true);
      await tick(200);
      answers.get("b")!(text("preview b"));
      await tick(0);
      answers.get("a")!(text("preview a"));
      await tick(0);
      expect(panel()).toHaveTextContent("preview b");
      move("ArrowUp");
      expect(panel()).toHaveAttribute("aria-busy", "true");
    });

    it("asks again after a failure", async () => {
      const preview = vi.fn(async (item: ListPopupItem) => {
        if (item.id === "a" && preview.mock.calls.length === 1) throw new Error("boom");
        return text(`preview ${item.id}`);
      });
      open({ preview });
      await tick(200);
      expect(panel()).toHaveTextContent("Could not load the preview");
      move("ArrowDown");
      await tick(200);
      move("ArrowUp");
      await tick(200);
      expect(panel()).toHaveTextContent("preview a");
    });

    it("drops cached previews when the items are replaced, even under the same id", async () => {
      let version = 1;
      const preview = vi.fn(async (item: ListPopupItem) => text(`preview ${item.id}${version}`));
      open({ preview });
      await tick(200);
      expect(panel()).toHaveTextContent("preview a1");
      version = 2;
      act(() => updatePopup("list", { items: [row("a"), row("b")] }));
      expect(panel()).toHaveAttribute("aria-busy", "true");
      await tick(200);
      expect(panel()).toHaveTextContent("preview a2");
    });

    it("drops cached previews when the document they were computed from changes", async () => {
      let doc = 1;
      open({ preview: async (item) => text(`preview ${item.id}${doc}`), previewSource: () => doc });
      await tick(200);
      move("ArrowDown");
      await tick(200);
      doc = 2;
      move("ArrowUp");
      expect(panel()).toHaveAttribute("aria-busy", "true");
      await tick(200);
      expect(panel()).toHaveTextContent("preview a2");
    });
  });
});

describe("documentation", () => {
  it("history helpers drop forward entries and clamp steps", () => {
    const e = (v: string) => ({ markup: { kind: "plaintext" as const, value: v }, language: null });
    const h = pushHistory({ entries: [e("a"), e("b"), e("c")], index: 0 }, e("d"));
    expect(h.entries.map((x) => x.markup.value)).toEqual(["a", "d"]);
    expect(h.index).toBe(1);
    expect(stepHistory(h, 1)).toBe(1);
    expect(stepHistory(h, -1)).toBe(0);
  });

  it("asks about the declared name when a link points at the start of a declaration", () => {
    expect(hoverCandidates("export class Foo extends Bar {", 0)).toEqual([0, 13, 25]);
  });

  it("lays out a long Kotlin data class one property per line, leaving KDoc examples alone", async () => {
    const fields = [
      "val region: String",
      "val tags: Map<String, List<Pair<Int, String>>> = ...",
      'val service: String? = "door, to door"',
      "val onChange: (Int, String) -> Unit = ...",
    ];
    const signature = `data class DeliveryOptions(${fields.join(", ")})`;
    const fence = ["```kotlin", signature, "```"].join("\n");
    const markup = { kind: "markdown" as const, value: [fence, "Example", fence].join("\n\n") };
    openPopup({
      kind: "doc",
      anchor: { x: 0, y: 0 },
      entries: [{ markup, language: "kotlin" }],
      index: 0,
      themeClasses: "",
    });
    render(<LspPopups />);
    await vi.waitFor(() => expect(document.querySelectorAll("[data-lsp-doc] pre code")).toHaveLength(2));
    const [declaration, example] = document.querySelectorAll("[data-lsp-doc] pre code");
    expect(declaration!.textContent).toBe(`data class DeliveryOptions(\n    ${fields.join(",\n    ")}\n)`);
    expect(example!.textContent).toBe(signature);
  });

  it("renders structured Python docstrings and Sphinx links in Quick Documentation", async () => {
    const markup = {
      kind: "markdown" as const,
      value: [
        "```python",
        "def load(path: str) -> bytes",
        "```",
        "",
        "Load a file.",
        "",
        ":param path: read :func:`os.path.join`",
        ":type path: str",
        ":returns: file bytes",
        ":rtype: bytes",
        ":raises OSError: unreadable",
      ].join("\n"),
    };
    openPopup({
      kind: "doc",
      anchor: { x: 0, y: 0 },
      entries: [{ markup, language: "Python" }],
      index: 0,
      themeClasses: "",
    });
    render(<LspPopups />);
    await vi.waitFor(() => expect(document.querySelectorAll("[data-lsp-doc] h4")).toHaveLength(3));
    const doc = document.querySelector("[data-lsp-doc]")!;
    expect([...doc.querySelectorAll("h4")].map((heading) => heading.textContent)).toEqual([
      tx("Parameters"),
      tx("Returns"),
      tx("Raises"),
    ]);
    const join = doc.querySelector("li a.cm-lsp-doc-role");
    expect(join?.textContent).toBe("os.path.join");
    expect(join?.getAttribute("href")).toContain("docs.python.org");
    expect(doc.querySelector("li code")?.textContent).toBe("path");
  });

  it("scrolls the focused documentation popup by line and page without claiming modified keys", () => {
    openPopup({
      kind: "doc",
      anchor: { x: 0, y: 0 },
      entries: [{ markup: { kind: "plaintext", value: "Long documentation" }, language: null }],
      index: 0,
      themeClasses: "",
    });
    render(<LspPopups />);
    const frame = document.querySelector<HTMLElement>('[data-lsp-doc="popup"]')!;
    const body = screen.getByText("Long documentation").closest(".cm-lsp-markdown")!.parentElement!;
    Object.defineProperty(body, "clientHeight", { value: 300 });
    expect(frame).not.toHaveFocus();
    act(() => focusPopup());
    expect(frame).toHaveFocus();
    expect(fireEvent.keyDown(frame, { key: "PageDown", shiftKey: true })).toBe(true);
    expect(body.scrollTop).toBe(0);
    expect(fireEvent.keyDown(frame, { key: "PageDown" })).toBe(false);
    expect(body.scrollTop).toBe(300);
    fireEvent.keyDown(frame, { key: "ArrowDown" });
    expect(body.scrollTop).toBeGreaterThan(300);
    fireEvent.keyDown(frame, { key: "ArrowUp" });
    expect(body.scrollTop).toBe(300);
    fireEvent.keyDown(frame, { key: "PageUp" });
    expect(body.scrollTop).toBe(0);

    const more = screen.getByRole("button", { name: "More Actions" });
    more.focus();
    expect(more).toHaveFocus();
    expect(fireEvent.keyDown(more, { key: "PageDown" })).toBe(true);
    expect(body.scrollTop).toBe(0);
  });

  it("walks the popup history with ← / → and opens the source with F4", async () => {
    const source = vi.fn(async () => loc("/p/b.ts", 3));
    openPopup({
      kind: "doc",
      anchor: { x: 0, y: 0 },
      entries: [
        { markup: { kind: "plaintext", value: "first" }, language: null },
        { markup: { kind: "plaintext", value: "second" }, language: null, source },
      ],
      index: 1,
      themeClasses: "",
    });
    const { container } = render(<LspPopups />);
    const frame = () => document.querySelector<HTMLElement>("[data-lsp-doc]")!;
    expect(frame().textContent).toContain("second");
    fireEvent.keyDown(frame(), { key: "ArrowLeft" });
    expect(frame().textContent).toContain("first");
    expect(screen.queryByRole("button", { name: "Edit Source" })).toBeNull();
    fireEvent.keyDown(frame(), { key: "ArrowRight" });
    expect(frame().textContent).toContain("second");
    fireEvent.keyDown(frame(), { key: "F4" });
    await vi.waitFor(() =>
      expect(openFile).toHaveBeenCalledWith("/p/b.ts", { selection: { line: 3, col: 4 }, focus: true }),
    );
    expect(container).toBeTruthy();
  });

  it("opens external documentation for the current history entry and hides it without a trusted URL", () => {
    const openExternal = vi.spyOn(openUrl, "openExternalUrl").mockResolvedValue(undefined);
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    const phpUrl = "https://www.php.net/manual/en/function.empty.php";
    useDocWindow.setState({
      entries: [
        { ...text("PHP construct"), externalUrl: phpUrl },
        text("Server documentation"),
        { ...text("Other documentation"), externalUrl: "http://example.com/manual" },
      ],
      index: 0,
      themeClasses: "",
    });
    render(<DocumentationWindow />);
    const external = () => screen.getByRole("button", { name: "External Documentation" });

    fireEvent.click(external());
    expect(openExternal).toHaveBeenLastCalledWith(phpUrl);
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(screen.queryByRole("button", { name: "External Documentation" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    fireEvent.click(external());
    expect(openExternal).toHaveBeenLastCalledWith("http://example.com/manual");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("button", { name: "External Documentation" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(external()).toBeVisible();
    expect(openExternal).toHaveBeenCalledTimes(2);
  });

  it.each([
    undefined,
    "",
    "not a URL",
    "javascript:alert(1)",
    "file:///tmp/manual.html",
    "mailto:docs@example.com",
    " https://example.com/manual",
  ])("does not offer external documentation for a missing or untrusted URL: %j", (externalUrl) => {
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    useDocWindow.setState({
      entries: [{ ...text("[PHP manual](https://www.php.net/manual/en/function.empty.php)"), externalUrl }],
      index: 0,
      themeClasses: "",
    });
    render(<DocumentationWindow />);
    expect(screen.queryByRole("button", { name: "External Documentation" })).not.toBeInTheDocument();
  });

  it("offers external documentation in More Actions only on trusted popup history entries", () => {
    const openExternal = vi.spyOn(openUrl, "openExternalUrl").mockResolvedValue(undefined);
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    const phpUrl = "https://www.php.net/manual/en/function.isset.php";
    openPopup({
      kind: "doc",
      anchor: { x: 0, y: 0 },
      entries: [text("Server documentation"), { ...text("PHP construct"), externalUrl: phpUrl }],
      index: 0,
      themeClasses: "",
    });
    render(<LspPopups />);
    const more = screen.getByRole("button", { name: "More Actions" });
    const external = () => screen.queryByRole("menuitem", { name: "External Documentation" });

    fireEvent.click(more);
    expect(external()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Forward/ }));
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "External Documentation" }));
    expect(openExternal).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith(phpUrl);
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: /^Back/ }));
    fireEvent.click(more);
    expect(external()).not.toBeInTheDocument();
  });

  it("replaces the displayed document when a second popup moves to the same history slot", () => {
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    useDocWindow.setState({ entries: [text("First document")], index: 0, themeClasses: "" });
    openPopup({ kind: "doc", anchor: { x: 0, y: 0 }, entries: [text("Second document")], index: 0, themeClasses: "" });
    const { container } = render(
      <>
        <LspPopups />
        <DocumentationWindow />
      </>,
    );
    const frame = container.querySelector<HTMLElement>('[data-lsp-doc="window"]')!;
    expect(frame).toHaveTextContent("First document");
    fireEvent.click(screen.getByRole("button", { name: "More Actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Show in Documentation Tool Window/ }));
    expect(frame).toHaveTextContent("Second document");
    expect(frame).not.toHaveTextContent("First document");
  });

  it("navigates the popup history from More Actions and moves it to the Documentation tool window", () => {
    openPopup({
      kind: "doc",
      anchor: { x: 0, y: 0 },
      entries: [
        { markup: { kind: "plaintext", value: "First document" }, language: null },
        { markup: { kind: "plaintext", value: "Second document" }, language: null },
      ],
      index: 1,
      themeClasses: "",
    });
    render(
      <>
        <LspPopups />
        <DocumentationWindow />
      </>,
    );
    const more = screen.getByRole("button", { name: "More Actions" });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: /^Back/ }));
    expect(screen.getByText("First document")).toBeVisible();
    fireEvent.click(more);
    expect(screen.getByRole("menuitem", { name: /^Forward/ })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Show in Documentation Tool Window/ }));
    expect(useLspPopup.getState().popup).toBeNull();
    expect(show).toHaveBeenCalledWith("documentation", true);
    expect(useDocWindow.getState().entries).toHaveLength(2);
    expect(useDocWindow.getState().index).toBe(0);
  });

  it("opens Find in Documentation from its translated toolbar button", () => {
    const before = useI18n.getState().texts;
    act(() => useI18n.setState({ texts: { ...before, "Find in Documentation": "在文档中查找" } }));
    try {
      const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
      useDocWindow.setState({ entries: [text("beta beta")], index: 0, themeClasses: "" });
      const { container } = render(<DocumentationWindow />);
      const find = screen.getByRole("button", { name: "在文档中查找" });

      fireEvent.click(find);
      const input = screen.getByRole("textbox", { name: "在文档中查找" });
      expect(input).toHaveFocus();
      fireEvent.change(input, { target: { value: "beta" } });
      expect(screen.getByRole("status")).toHaveTextContent("1/2");
      expect(container.querySelectorAll("[data-doc-search-match]")).toHaveLength(2);
    } finally {
      act(() => useI18n.setState({ texts: before }));
    }
  });

  it("pins the Documentation tool window without disturbing its history, position or theme", () => {
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    useDocWindow.setState({
      entries: [text("First document"), text("Second document")],
      index: 1,
      themeClasses: "cm-theme-dark",
    });
    render(<DocumentationWindow />);
    const pin = screen.getByRole("button", { name: "Keep This Documentation" });
    expect(pin).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(pin);
    expect(pin).toHaveAttribute("aria-pressed", "true");
    expect(useDocWindowOptions.getState().pinned).toBe(true);
    expect(useDocWindow.getState()).toEqual({
      entries: [text("First document"), text("Second document")],
      index: 1,
      themeClasses: "cm-theme-dark",
    });

    fireEvent.click(pin);
    expect(pin).toHaveAttribute("aria-pressed", "false");
    expect(useDocWindowOptions.getState().pinned).toBe(false);
  });

  it("toggles Auto-Update from the Documentation tool window toolbar and saves it", () => {
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    useDocWindow.setState({ entries: [text("Documentation")], index: 0, themeClasses: "" });
    render(<DocumentationWindow />);
    const autoUpdate = screen.getByRole("button", { name: "Auto-Update" });
    expect(autoUpdate).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(autoUpdate);
    expect(autoUpdate).toHaveAttribute("aria-pressed", "false");
    expect(useDocumentationSettings.getState().autoUpdate).toBe(false);
    expect(JSON.parse(localStorage.getItem(DOCUMENTATION_SETTINGS_KEY)!)).toEqual({
      openInPopup: false,
      autoUpdate: false,
    });

    fireEvent.click(autoUpdate);
    expect(autoUpdate).toHaveAttribute("aria-pressed", "true");
    expect(useDocumentationSettings.getState().autoUpdate).toBe(true);
  });

  it("offers the popup-first preference in More Actions without closing the menu", () => {
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    openPopup({
      kind: "doc",
      anchor: { x: 0, y: 0 },
      entries: [text("Documentation")],
      index: 0,
      themeClasses: "",
    });
    render(<LspPopups />);
    fireEvent.click(screen.getByRole("button", { name: "More Actions" }));
    const toggle = () => screen.getByRole("menuitemcheckbox", { name: "Open quick documentation in popup" });
    expect(toggle()).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(useDocumentationSettings.getState().openInPopup).toBe(true);
    expect(JSON.parse(localStorage.getItem(DOCUMENTATION_SETTINGS_KEY)!)).toEqual({
      openInPopup: true,
      autoUpdate: true,
    });

    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("finds and navigates matches only in the Documentation tool window", () => {
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    openPopup({ kind: "doc", anchor: { x: 0, y: 0 }, entries: [text("popup beta")], index: 0, themeClasses: "" });
    useDocWindow.setState({ entries: [text("Alpha beta. BETA beta.")], index: 0, themeClasses: "" });
    const { container } = render(
      <>
        <LspPopups />
        <DocumentationWindow />
      </>,
    );
    const frame = container.querySelector<HTMLElement>('[data-lsp-doc="window"]')!;
    const popup = document.querySelector<HTMLElement>('[data-lsp-doc="popup"]')!;
    fireEvent.keyDown(popup, { key: "f", ctrlKey: true });
    expect(screen.queryByRole("search")).not.toBeInTheDocument();

    fireEvent.keyDown(frame, { key: "f", metaKey: true });
    const input = screen.getByRole("textbox", { name: "Find in Documentation" }) as HTMLInputElement;
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "beta" } });
    expect(screen.getByRole("status")).toHaveTextContent("1/3");
    expect(container.querySelectorAll("[data-doc-search-match]")).toHaveLength(3);
    expect(container.querySelector("[data-doc-search-current]")).toHaveTextContent("beta");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("status")).toHaveTextContent("2/3");
    expect(container.querySelector("[data-doc-search-current]")).toHaveTextContent("BETA");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByRole("status")).toHaveTextContent("1/3");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByRole("status")).toHaveTextContent("3/3");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("status")).toHaveTextContent("1/3");

    frame.focus();
    fireEvent.keyDown(frame, { key: "f", ctrlKey: true });
    expect(input).toHaveFocus();
    expect(input).toHaveValue("beta");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(4);

    // Arrow keys edit the query instead of stepping the documentation history.
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    expect(frame).toHaveTextContent("Alpha beta. BETA beta.");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(container.querySelectorAll("[data-doc-search-match]")).toHaveLength(0);
    expect(frame).toHaveFocus();

    fireEvent.keyDown(frame, { key: "f", ctrlKey: true });
    expect(screen.getByRole("textbox", { name: "Find in Documentation" })).toHaveValue("");
  });

  it("keeps the query but searches the current page after history navigation", () => {
    const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
    useDocWindow.setState({ entries: [text("needle"), text("needle needle")], index: 1, themeClasses: "" });
    const { container } = render(<DocumentationWindow />);
    const frame = container.querySelector<HTMLElement>('[data-lsp-doc="window"]')!;
    fireEvent.keyDown(frame, { key: "f", metaKey: true });
    const input = screen.getByRole("textbox", { name: "Find in Documentation" });
    fireEvent.change(input, { target: { value: "needle" } });
    expect(screen.getByRole("status")).toHaveTextContent("1/2");

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(frame).toHaveTextContent("needle");
    expect(input).toHaveValue("needle");
    expect(screen.getByRole("status")).toHaveTextContent("1/1");
    expect(container.querySelectorAll("[data-doc-search-match]")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(screen.getByRole("status")).toHaveTextContent("1/2");
    expect(container.querySelectorAll("[data-doc-search-match]")).toHaveLength(2);
  });

  it("rehighlights asynchronously updated documentation and keeps the active match without scrolling", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
      useDocWindow.setState({ entries: [text("beta beta")], index: 0, themeClasses: "" });
      const { container } = render(<DocumentationWindow />);
      const frame = container.querySelector<HTMLElement>('[data-lsp-doc="window"]')!;
      fireEvent.keyDown(frame, { key: "f", ctrlKey: true });
      const input = screen.getByRole("textbox", { name: "Find in Documentation" });
      fireEvent.change(input, { target: { value: "beta" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.getByRole("status")).toHaveTextContent("2/2");
      scroll.mockClear();

      await act(async () => {
        frame.querySelector(".cm-lsp-markdown")!.replaceChildren("beta beta beta");
      });
      await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2/3"));
      expect(container.querySelectorAll("[data-doc-search-match]")).toHaveLength(3);
      const current = container.querySelector("[data-doc-search-current]");
      expect(current?.getAttribute("data-doc-search-match")).toBe("1");
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      scroll.mockRestore();
    }
  });

  it("reserves Find and Escape from the IDE keymap only while the Documentation bar owns them", () => {
    const keymap = useKeymap.getState();
    const platform = usePlatform.getState();
    usePlatform.setState({ os: "windows" });
    useKeymap.setState({
      preset: "intellij-windows",
      overrides: { "test.documentationFind": ["Ctrl+F"], "test.documentationEscape": ["Escape"] },
      extensions: {},
    });
    const editorFind = vi.fn();
    const focusEditor = vi.fn();
    const disposers = [
      registerAction({ id: "test.documentationFind", title: "Editor Find", run: editorFind }),
      registerAction({ id: "test.documentationEscape", title: "Focus Editor", run: focusEditor }),
      installKeyboardDispatcher(window),
    ];
    let view: ReturnType<typeof render> | undefined;
    try {
      const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
      useDocWindow.setState({ entries: [text("beta beta")], index: 0, themeClasses: "" });
      view = render(<DocumentationWindow />);
      const frame = view.container.querySelector<HTMLElement>('[data-lsp-doc="window"]')!;
      fireEvent.keyDown(frame, { key: "f", code: "KeyF", ctrlKey: true });
      const input = screen.getByRole("textbox", { name: "Find in Documentation" });
      expect(input).toHaveFocus();
      expect(editorFind).not.toHaveBeenCalled();

      fireEvent.change(input, { target: { value: "beta" } });
      frame.focus();
      fireEvent.keyDown(frame, { key: "Escape", code: "Escape" });
      expect(screen.queryByRole("search")).not.toBeInTheDocument();
      expect(frame).toHaveFocus();
      expect(focusEditor).not.toHaveBeenCalled();

      fireEvent.keyDown(frame, { key: "Escape", code: "Escape" });
      expect(focusEditor).toHaveBeenCalledOnce();
    } finally {
      view?.unmount();
      disposers.reverse().forEach((dispose) => dispose());
      useKeymap.setState(keymap, true);
      usePlatform.setState(platform, true);
    }
  });
});

describe("hover documentation", () => {
  const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });
  const frame = (el: Element) => el.querySelector<HTMLElement>('[data-lsp-doc="hover"]')!;
  afterEach(() => document.body.replaceChildren());

  it("shows the hovered documentation in the same view as F1's, laid out when create() returns", async () => {
    const docHover: ContributedHover = (state, pos) => {
      const w = state.wordAt(pos);
      return w ? { from: w.from, to: w.to, markdown: "hovered docs" } : null;
    };
    const view = new EditorView({
      state: EditorState.create({
        doc: "query.FlightPlan",
        extensions: [EditorState.languageData.of(() => [{ [CONTRIBUTED_HOVER]: docHover }])],
      }),
      parent: document.body.appendChild(document.createElement("div")),
    });
    const tooltip = await hoverSource(view, 2);
    let created!: { dom: HTMLElement; destroy: () => void };
    // Asserted inside a synchronous act(): `create()` has to leave a laid-out popup behind, since
    // CodeMirror places the tooltip in the measure pass that follows it.
    act(() => {
      created = tooltip!.create() as typeof created;
      expect(frame(created.dom).textContent).toContain("hovered docs");
    });
    await act(async () => void document.body.appendChild(created.dom));
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    created.destroy();
    view.destroy();
  });

  it("shows and copies the import statement of the current entry only", async () => {
    const copy = vi.spyOn(clipboard, "writeClipboardText").mockResolvedValue();
    const statement = (value: string | null) => vi.fn(async () => value);
    const first = { ...text("first"), importStatement: statement("from shop.pricing import total") };
    const doc = hoverDoc(first, vi.fn());
    doc.setState({ entries: [first, text("second"), { ...text("third"), importStatement: statement(null) }] });
    const onResize = vi.fn();
    const el = document.body.appendChild(document.createElement("div"));
    await act(async () => void mountHoverDoc(el, doc, onResize));
    expect(frame(el).textContent).toContain("from shop.pricing import total");
    expect(onResize).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Copy Import Statement" }));
    expect(copy).toHaveBeenCalledWith("from shop.pricing import total");
    // The copy button is gone on the next page: the view keeps the keyboard.
    screen.getByRole("button", { name: "Copy Import Statement" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(frame(el)).toHaveFocus();
    await act(async () => void fireEvent.keyDown(frame(el), { key: "ArrowLeft" }));
    for (const next of ["second", "third"]) {
      // oxlint-disable-next-line no-await-in-loop -- one history step after the other
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Forward" })));
      expect(frame(el).textContent).toContain(next);
      expect(screen.queryByRole("button", { name: "Copy Import Statement" })).toBeNull();
    }
  });

  it("walks its history with ← / →; Edit Source closes the hover", async () => {
    const close = vi.fn();
    const source = vi.fn(async () => loc("/p/b.ts", 3));
    const doc = hoverDoc(text("first"), close);
    doc.setState({ entries: [text("first"), { ...text("second"), source }], index: 1 });
    const el = document.body.appendChild(document.createElement("div"));
    await act(async () => void mountHoverDoc(el, doc));
    expect(frame(el).textContent).toContain("second");
    fireEvent.keyDown(frame(el), { key: "ArrowLeft" });
    expect(frame(el).textContent).toContain("first");
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(frame(el).textContent).toContain("second");
    fireEvent.keyDown(frame(el), { key: "F4" });
    await vi.waitFor(() =>
      expect(openFile).toHaveBeenCalledWith("/p/b.ts", { selection: { line: 3, col: 4 }, focus: true }),
    );
    expect(close).toHaveBeenCalled();
  });

  it("does not open the tool-window find bar from Ctrl/Cmd+F", async () => {
    const el = document.body.appendChild(document.createElement("div"));
    let destroy: (() => void) | undefined;
    await act(async () => {
      destroy = mountHoverDoc(el, hoverDoc(text("hovered beta"), vi.fn()));
    });
    fireEvent.keyDown(frame(el), { key: "f", ctrlKey: true });
    fireEvent.keyDown(frame(el), { key: "f", metaKey: true });
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(el.querySelector("[data-doc-search-match]")).toBeNull();
    await act(async () => destroy?.());
  });

  it("keeps each hover's history apart (an editor shown again brings its hover back)", async () => {
    const [a, b] = [hoverDoc(text("in a.go"), vi.fn()), hoverDoc(text("in b.rs"), vi.fn())];
    const [elA, elB] = [0, 1].map(() => document.body.appendChild(document.createElement("div")));
    await act(async () => {
      mountHoverDoc(elA!, a);
      mountHoverDoc(elB!, b);
    });
    await act(async () => b.setState({ entries: [text("in b.rs"), text("followed in b.rs")], index: 1 }));
    expect(frame(elA!).textContent).toContain("in a.go");
    expect(frame(elB!).textContent).toContain("followed in b.rs");
  });

  it("moves its history to the Documentation tool window", async () => {
    const close = vi.fn();
    const el = document.body.appendChild(document.createElement("div"));
    await act(async () => void mountHoverDoc(el, hoverDoc(text("hovered"), close)));
    fireEvent.click(screen.getByRole("button", { name: "Show in Documentation Tool Window" }));
    expect(close).toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith("documentation", true);
    expect(useDocWindow.getState().entries[0]?.markup.value).toBe("hovered");
  });

  it("keeps the hover's theme classes when moving to the Documentation tool window", async () => {
    useDocWindow.setState({ entries: [], index: 0, themeClasses: "" });
    const el = document.body.appendChild(document.createElement("div"));
    await act(async () => void mountHoverDoc(el, hoverDoc(text("hovered"), vi.fn(), "cm-theme-hover")));
    render(<DocumentationWindow />);
    fireEvent.click(screen.getByRole("button", { name: "Show in Documentation Tool Window" }));
    expect(useDocWindow.getState().themeClasses).toBe("cm-theme-hover");
    expect(document.querySelector<HTMLElement>('[data-lsp-doc="window"]')!).toHaveClass("cm-theme-hover");
  });
});

describe("quick definition popup", () => {
  it("switches between several definitions with ← / → and edits the source with F4", () => {
    openPopup({
      kind: "definition",
      anchor: { x: 0, y: 0 },
      targets: [
        { location: loc("/p/a.ts", 1), name: "run", firstLine: 0, text: "function run() {}", language: null },
        { location: loc("/p/b.ts", 5), name: "run", firstLine: 4, text: "run(): void;", language: null },
      ],
      index: 0,
      themeClasses: "",
      codeStyle: { fontSize: "16px", lineHeight: "24px" },
    });
    render(<LspPopups />);
    const frame = () => screen.getByRole("dialog", { name: "Definition" }).firstElementChild as HTMLElement;
    expect(screen.getByText("1/2")).toBeTruthy();
    fireEvent.keyDown(frame(), { key: "ArrowRight" });
    expect(screen.getByText("2/2")).toBeTruthy();
    expect(frame().textContent).toContain("run(): void;");
    fireEvent.keyDown(frame(), { key: "F4" });
    expect(openFile).toHaveBeenCalledWith("/p/b.ts", { selection: { line: 5, col: 4 }, focus: true });
  });
});

describe("symbol rename dialog", () => {
  const open = (options: Partial<Extract<LspPopup, { kind: "symbolRename" }>> = {}) => {
    const onSubmit = vi.fn();
    openPopup({
      kind: "symbolRename",
      title: "Rename 'a'",
      initial: "a",
      themeClasses: "",
      onSubmit,
      ...options,
    });
    render(<LspPopups />);
    return onSubmit;
  };

  it("offers the comments option only when asked", () => {
    open({ commentsOption: true });
    expect(screen.getByRole("checkbox", { name: "Search in comments and strings" })).not.toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "Search for text occurrences" })).toBeNull();
  });

  it("offers the text occurrences option only when asked", () => {
    open({ textOccurrencesOption: true });
    expect(screen.getByRole("checkbox", { name: "Search for text occurrences" })).not.toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "Search in comments and strings" })).toBeNull();
  });

  it("shows both options when both are offered", () => {
    open({ commentsOption: true, textOccurrencesOption: true });
    expect(screen.getByRole("checkbox", { name: "Search in comments and strings" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Search for text occurrences" })).toBeInTheDocument();
  });

  it("remembers both options on Rename", () => {
    const onSubmit = open({ commentsOption: true, textOccurrencesOption: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "Search in comments and strings" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Search for text occurrences" }));
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(onSubmit).toHaveBeenCalledWith("a");
    expect(localStorage.getItem("openidea.rename.searchInComments")).toBe("true");
    expect(localStorage.getItem("openidea.rename.searchForTextOccurrences")).toBe("true");
  });

  it("does not remember changes on Cancel", () => {
    const onSubmit = open({ commentsOption: true, textOccurrencesOption: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "Search in comments and strings" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Search for text occurrences" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(localStorage.getItem("openidea.rename.searchInComments")).toBeNull();
    expect(localStorage.getItem("openidea.rename.searchForTextOccurrences")).toBeNull();
  });
});

describe("reformat dialog", () => {
  it("offers only whole-file formatting when the editor has no selection", () => {
    const onRun = vi.fn();
    openPopup({
      kind: "reformat",
      title: "Reformat File",
      hasSelection: false,
      hasVcsChanges: false,
      canOptimizeImports: true,
      canRearrange: false,
      initial: { selectionOnly: false, changedTextOnly: false, optimizeImports: false, rearrange: false },
      onRun,
    });
    render(<LspPopups />);
    const scope = within(screen.getByRole("group", { name: "Scope" }));
    expect(scope.getByRole("radio", { name: "Only VCS changed text" })).toBeDisabled();
    expect(scope.getByRole("radio", { name: "Selected text" })).toBeDisabled();
    expect(scope.getByRole("radio", { name: "Whole file" })).toBeChecked();
    const options = within(screen.getByRole("group", { name: "Options" }));
    expect(options.getByRole("checkbox", { name: "Optimize imports" })).not.toBeChecked();
    expect(options.getByRole("checkbox", { name: "Rearrange entries" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(onRun).toHaveBeenCalledWith({
      selectionOnly: false,
      changedTextOnly: false,
      optimizeImports: false,
      rearrange: false,
    });
  });

  it("rearranges entries of a whole file only", () => {
    const onRun = vi.fn();
    openPopup({
      kind: "reformat",
      title: "Reformat File",
      hasSelection: true,
      hasVcsChanges: true,
      canOptimizeImports: true,
      canRearrange: true,
      initial: { selectionOnly: true, changedTextOnly: false, optimizeImports: false, rearrange: true },
      onRun,
    });
    render(<LspPopups />);
    const rearrange = within(screen.getByRole("group", { name: "Options" })).getByRole("checkbox", {
      name: "Rearrange entries",
    });
    // Members move as a whole: not with Selected text.
    expect(rearrange).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Whole file" }));
    expect(rearrange).toBeEnabled();
    expect(rearrange).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(onRun).toHaveBeenCalledWith({
      selectionOnly: false,
      changedTextOnly: false,
      optimizeImports: false,
      rearrange: true,
    });
  });

  it("reformats only the VCS changed text when the file has uncommitted changes, as last chosen", () => {
    const onRun = vi.fn();
    openPopup({
      kind: "reformat",
      title: "Reformat File",
      hasSelection: false,
      hasVcsChanges: true,
      canOptimizeImports: true,
      canRearrange: true,
      initial: { selectionOnly: true, changedTextOnly: true, optimizeImports: false, rearrange: true },
      onRun,
    });
    render(<LspPopups />);
    expect(screen.getByRole("radio", { name: "Only VCS changed text" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Rearrange entries" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(onRun).toHaveBeenCalledWith({
      selectionOnly: false,
      changedTextOnly: true,
      optimizeImports: false,
      rearrange: true,
    });
  });
});

describe("plugin rename policy dialog", () => {
  it("blocks invalid or unvalidated names and ignores an older answer", async () => {
    vi.useFakeTimers();
    const waiters = new Map<string, (reason: string | null) => void>();
    const validate = vi.fn((name: string) => new Promise<string | null>((resolve) => waiters.set(name, resolve)));
    const onSubmit = vi.fn();
    try {
      openPopup({ kind: "symbolRename", title: "Rename 'old'", initial: "old", themeClasses: "", validate, onSubmit });
      render(<LspPopups />);
      const field = screen.getByLabelText("New name");
      const rename = screen.getByRole("button", { name: "Rename" });
      expect(rename).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
        waiters.get("old")?.(null);
      });
      expect(rename).toBeEnabled();

      fireEvent.change(field, { target: { value: "bad name" } });
      expect(rename).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
        waiters.get("bad name")?.("No spaces in alias");
      });
      expect(screen.getByText("No spaces in alias")).toBeVisible();
      expect(rename).toBeDisabled();

      fireEvent.change(field, { target: { value: "stale" } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      fireEvent.change(field, { target: { value: "new.alias" } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
        waiters.get("new.alias")?.(null);
      });
      expect(rename).toBeEnabled();
      await act(async () => {
        waiters.get("stale")?.("stale error");
      });
      expect(screen.queryByText("stale error")).not.toBeInTheDocument();
      expect(rename).toBeEnabled();
      // A change that trims to the same name must not clear the validated result forever.
      fireEvent.change(field, { target: { value: "new.alias " } });
      expect(rename).toBeEnabled();
      fireEvent.click(rename);
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith("new.alias");
    } finally {
      vi.useRealTimers();
    }
  });
});
