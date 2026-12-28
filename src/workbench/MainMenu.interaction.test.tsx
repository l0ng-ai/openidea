import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, type Settings } from "@/platform/ipc";
import { clearContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { getAction, registerActions } from "@/platform/actions";
import { usePlatform } from "@/platform/platformInfo";
import { installKeyboardDispatcher, suspendKeyboardDispatch, useKeymap } from "@/platform/keymap";
import { setLocale } from "@/platform/i18n";
import { MainMenu } from "./MainMenu";

let available = 500;
let resize: () => void;
const savedProject = useProject.getState();
let dispose: () => void;
const setStyle = (style: string) =>
  useProject.setState({ settings: { appearance: { mainMenuStyle: style } } as Settings });
const alt = () => {
  fireEvent.keyDown(window, { key: "Alt", altKey: true });
  fireEvent.keyUp(window, { key: "Alt" });
};

beforeEach(() => {
  available = 500;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe(element: HTMLElement) {
        if (element.className.includes("mainMenuSlot")) resize = this.callback;
      }
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => available);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.className.includes("mainMenuSlot")) return new DOMRect(0, 0, available, 30);
    if (this.parentElement?.className.includes("menuMeasure")) {
      const index = Array.from(this.parentElement.children).indexOf(this);
      return new DOMRect(index * 70, 0, this.textContent ? 68 : 28, 28);
    }
    return new DOMRect();
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(300);
  vi.spyOn(commands, "menuModel").mockResolvedValue([
    {
      kind: "submenu",
      id: "file",
      label: "File",
      children: [{ kind: "action", id: "test.open", label: "Open", hint: null, arg: null, checked: null }],
    },
    {
      kind: "submenu",
      id: "edit",
      label: "Edit",
      children: [{ kind: "action", id: "test.undo", label: "Undo", hint: null, arg: null, checked: null }],
    },
  ]);
  dispose = registerActions([
    { id: "test.open", title: "Open", category: "Test", run: vi.fn() },
    { id: "test.undo", title: "Undo", category: "Test", run: vi.fn() },
  ]);
  setStyle("hamburger");
});
afterEach(() => {
  dispose();
  useProject.setState(savedProject);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const titles = () => within(screen.getByRole("menubar"));
/** The menu bar renders empty until the menu model arrives, so wait for its titles. */
const titlesReady = () => screen.findAllByRole("menuitem");

describe("main menu mnemonics", () => {
  const savedPlatform = usePlatform.getState();
  const savedKeymap = useKeymap.getState();
  let stopDispatch: () => void;
  beforeEach(() => {
    usePlatform.setState({ os: "linux" });
    stopDispatch = installKeyboardDispatcher();
  });
  afterEach(() => {
    stopDispatch();
    usePlatform.setState(savedPlatform);
    useKeymap.setState(savedKeymap);
    clearContext("popupOpen");
  });
  const press = (key: string, extra: KeyboardEventInit = {}) =>
    fireEvent.keyDown(document.activeElement!, { key, code: `Key${key.toUpperCase()}`, altKey: true, ...extra });
  const mount = async (style = "merged", row = false, mainMenuAlt = false) => {
    useProject.setState({ settings: { appearance: { mainMenuStyle: style, mainMenuAlt } } as Settings });
    render(
      <>
        <input aria-label="Editor field" />
        <MainMenu row={row} />
      </>,
    );
    // The collapsed style shows no titles to wait for, so wait for the model itself.
    await act(() => Promise.all(vi.mocked(commands.menuModel).mock.results.map((result) => result.value)));
    const editor = screen.getByRole("textbox", { name: "Editor field" });
    editor.focus();
    return editor;
  };

  it.each([
    { style: "hamburger", narrow: false, row: false },
    { style: "merged", narrow: false, row: false },
    { style: "merged", narrow: true, row: false },
    { style: "toolbar", narrow: false, row: true },
  ])("opens File and Edit with lone Alt disabled ($style, narrow=$narrow)", async ({ style, narrow, row }) => {
    if (narrow) available = 100;
    const editor = await mount(style, row);
    alt();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(editor).toHaveFocus();
    fireEvent.keyDown(editor, { key: "Alt", altKey: true });
    press("f");
    expect(await screen.findByRole("menu", { name: "File" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Open" })).toHaveFocus();
    press("e");
    expect(await screen.findByRole("menu", { name: "Edit" })).toBeInTheDocument();
    fireEvent.keyUp(document.activeElement!, { key: "Alt" });
    expect(screen.getByRole("menu", { name: "Edit" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(getAction("test.undo")!.run).toHaveBeenCalledOnce();
    expect(editor).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([
    { style: "hamburger", narrow: false, row: false },
    { style: "merged", narrow: false, row: false },
    { style: "merged", narrow: true, row: false },
    { style: "toolbar", narrow: false, row: true },
  ])("returns to the invoking field after switching menus ($style, narrow=$narrow)", async ({ style, narrow, row }) => {
    if (narrow) available = 100;
    const editor = await mount(style, row);
    press("f");
    expect(await screen.findByRole("menuitem", { name: "Open" })).toHaveFocus();
    press("e");
    expect(await screen.findByRole("menuitem", { name: "Undo" })).toHaveFocus();
    fireEvent.keyUp(document.activeElement!, { key: "Alt" });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    if (row || style === "merged") {
      expect(titles().getByRole("menuitem", { name: narrow ? "Main Menu" : "Edit" })).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    }
    expect(editor).toHaveFocus();
  });

  it("focuses the first item when switching away from an open submenu", async () => {
    const model = await commands.menuModel();
    const file = model[0];
    if (file?.kind === "submenu")
      file.children.push({ kind: "submenu", id: "more", label: "More", children: [...file.children], current: null });
    await mount("hamburger");
    press("f");
    await screen.findByRole("menu", { name: "File" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    press("e");
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menu", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Undo" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.getByRole("textbox", { name: "Editor field" })).toHaveFocus();
  });

  it("does not close the mnemonic menu on Alt release when lone Alt is enabled", async () => {
    await mount("hamburger", false, true);
    fireEvent.keyDown(document.activeElement!, { key: "Alt", altKey: true });
    press("e");
    fireEvent.keyUp(document.activeElement!, { key: "Alt" });
    expect(await screen.findByRole("menu", { name: "Edit" })).toBeInTheDocument();
  });

  it.each(["Alt+F", "Alt+F E"])("lets the keymap consume %s before the mnemonic", async (binding) => {
    useKeymap.setState({ overrides: { "test.undo": [binding] } });
    await mount();
    press("f");
    expect(screen.queryByRole("menu")).toBeNull();
    if (binding.includes(" ")) press("e", { altKey: false });
    expect(getAction("test.undo")!.run).toHaveBeenCalledOnce();
  });

  it("leaves Alt+letter untouched when menu mnemonics are disabled", async () => {
    const editor = await mount("toolbar", true);
    const file = titles().getByRole("menuitem", { name: "File" });
    fireEvent.keyDown(editor, { key: "Alt", altKey: true });
    expect(file).toHaveAttribute("aria-keyshortcuts", "Alt+F");
    act(() => {
      const settings = useProject.getState().settings!;
      useProject.setState({ settings: { ...settings, appearance: { ...settings.appearance, menuMnemonics: false } } });
    });
    expect(file).not.toHaveAttribute("aria-keyshortcuts");
    expect(file.querySelector("u")).toBeNull();
    expect(press("f")).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(editor).toHaveFocus();
    useKeymap.setState({ overrides: { "test.undo": ["Alt+F"] } });
    press("f");
    expect(getAction("test.undo")!.run).toHaveBeenCalledOnce();
  });

  it("leaves consumed keys, shortcut recording, dialogs, IME and other modifiers alone", async () => {
    await mount();
    for (const extra of [
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { isComposing: true },
      { keyCode: 229 },
    ])
      press("f", extra);
    const resume = suspendKeyboardDispatch();
    try {
      press("f");
    } finally {
      resume();
    }
    setContext("popupOpen", true);
    press("f");
    setContext("popupOpen", false);
    const consume = (event: Event) => event.preventDefault();
    document.addEventListener("keydown", consume);
    press("f");
    document.removeEventListener("keydown", consume);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps Option combinations available on macOS", async () => {
    usePlatform.setState({ os: "macos" });
    await mount();
    press("f");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes the collapsed mnemonic menu when the full menu bar fits again", async () => {
    available = 100;
    await mount();
    press("e");
    expect(await screen.findByRole("menu", { name: "Edit" })).toBeInTheDocument();
    available = 500;
    act(() => resize());
    expect(screen.getByRole("menubar")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("provides distinct mnemonics for every top-level menu", async () => {
    const entries = [
      ["file", "File", "F"],
      ["edit", "Edit", "E"],
      ["view", "View", "V"],
      ["navigate", "Navigate", "N"],
      ["code", "Code", "C"],
      ["refactor", "Refactor", "R"],
      ["build", "Build", "B"],
      ["run", "Run", "U"],
      ["git", "Git", "S"],
      ["tools", "Tools", "T"],
      ["window", "Window", "W"],
      ["help", "Help", "H"],
    ];
    vi.mocked(commands.menuModel).mockResolvedValue(
      entries.map(([id, label]) => ({
        kind: "submenu",
        id: id!,
        label: label!,
        children: [{ kind: "action", id: "test.open", label: "Open", hint: null, arg: null, checked: null }],
      })),
    );
    await mount("toolbar", true);
    for (const [, name, key] of entries) {
      press(key!);
      expect(screen.getByRole("menu", { name: name! })).toBeInTheDocument();
      expect(titles().getByRole("menuitem", { name: name! })).toHaveAttribute("aria-keyshortcuts", `Alt+${key}`);
    }
  });

  it("keeps the mnemonic visible in Chinese labels and clears the Alt state on blur", async () => {
    await setLocale("zh");
    try {
      await mount();
      const file = titles().getByRole("menuitem", { name: "文件" });
      expect(file).toHaveTextContent("文件(F)");
      fireEvent.keyDown(document.activeElement!, { key: "Alt", altKey: true });
      expect(screen.getByRole("menubar")).toHaveAttribute("data-mnemonics");
      expect(file.querySelector("u")).toHaveTextContent("F");
      fireEvent.blur(window);
      expect(screen.getByRole("menubar")).not.toHaveAttribute("data-mnemonics");
      press("f");
      expect(await screen.findByRole("menu", { name: "文件" })).toBeInTheDocument();
    } finally {
      await act(() => setLocale("en"));
    }
  });
});

describe("main menu action focus", () => {
  it.each([
    { style: "hamburger", narrow: false, row: false },
    { style: "merged", narrow: false, row: false },
    { style: "merged", narrow: true, row: false },
    { style: "toolbar", narrow: false, row: true },
  ])("restores the invoking field before Undo runs ($style, narrow=$narrow)", async ({ style, narrow, row }) => {
    if (narrow) available = 100;
    setStyle(style);
    const focusAtUndo = vi.fn(() => document.activeElement);
    vi.mocked(getAction("test.undo")!.run).mockImplementation(() => {
      focusAtUndo();
    });
    render(
      <>
        <input aria-label="Editor field" />
        <MainMenu row={row} />
      </>,
    );
    const field = screen.getByRole("textbox", { name: "Editor field" });
    field.focus();
    const open = (button: HTMLElement) => {
      fireEvent.pointerDown(button);
      button.focus();
      fireEvent.click(button);
    };
    if (style === "hamburger") open(screen.getByRole("button", { name: "Main Menu" }));
    if (narrow) {
      open(await screen.findByRole("menuitem", { name: "Main Menu" }));
      const root = await screen.findByRole("menu", { name: "Main Menu" });
      fireEvent.click(within(root).getByRole("menuitem", { name: /Edit/ }));
    } else open(await screen.findByRole("menuitem", { name: "Edit" }));
    const undo = await screen.findByRole("menuitem", { name: "Undo" });
    expect(undo).toHaveFocus();
    fireEvent.click(undo);
    expect(focusAtUndo).toHaveReturnedWith(field);
    expect(field).toHaveFocus();
  });
});

describe("main menu presentation", () => {
  it("keeps the hamburger default, expanding on click and collapsing on Escape", async () => {
    const expanded = vi.fn();
    render(<MainMenu onExpandedChange={expanded} />);
    expect(screen.queryByRole("menubar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Main Menu" }));
    expect(await screen.findByRole("menu", { name: "File" })).toBeInTheDocument();
    expect(expanded).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(await screen.findByRole("menu", { name: "Edit" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menubar")).toBeNull();
    expect(screen.getByRole("button", { name: "Main Menu" })).toBeInTheDocument();
    expect(expanded).toHaveBeenLastCalledWith(false);
    alt();
    expect(await screen.findByRole("menu", { name: "File" })).toBeInTheDocument();
  });

  it("shows merged titles, switches menus with arrows, and retains titles after dismissal or an action", async () => {
    setStyle("merged");
    const expanded = vi.fn();
    render(
      <>
        <MainMenu onExpandedChange={expanded} />
        <button>Toolbar control</button>
      </>,
    );
    await titlesReady();
    expect(screen.queryByRole("button", { name: "Main Menu" })).toBeNull();
    fireEvent.click(titles().getByRole("menuitem", { name: "File" }));
    expect(await screen.findByRole("menu", { name: "File" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(await screen.findByRole("menu", { name: "Edit" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(await screen.findByRole("menu", { name: "File" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("menubar")).toBeInTheDocument();
    fireEvent.click(titles().getByRole("menuitem", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Undo" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("menubar")).toBeInTheDocument();
    fireEvent.click(titles().getByRole("menuitem", { name: "File" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Toolbar control" }));
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(expanded).not.toHaveBeenCalledWith(true);
  });

  it.each(["hamburger", "merged"])("%s ignores a lone Alt press when the setting is off", async (style) => {
    setStyle(style);
    const setAltMenu = (on: boolean) =>
      act(() =>
        useProject.setState({ settings: { appearance: { mainMenuStyle: style, mainMenuAlt: on } } as Settings }),
      );
    await setAltMenu(false);
    render(
      <>
        <button>Editor</button>
        <MainMenu />
      </>,
    );
    if (style === "merged") await titlesReady();
    const editor = screen.getByRole("button", { name: "Editor" });
    editor.focus();
    alt();
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    expect(screen.queryByRole("menu")).toBeNull();
    if (style === "hamburger") expect(screen.queryByRole("menubar")).toBeNull();
    else expect(editor).toHaveFocus();
    // Turning it back on restores the behavior without a remount.
    await setAltMenu(true);
    alt();
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    if (style === "hamburger") expect(await screen.findByRole("menu", { name: "File" })).toBeInTheDocument();
    else expect(titles().getByRole("menuitem", { name: "File" })).toHaveFocus();
  });

  it.each(["hamburger", "merged"])(
    "%s switches on title clicks without an outside dismissal, then closes for toolbar clicks",
    async (style) => {
      setStyle(style);
      render(
        <>
          <MainMenu />
          <button>Toolbar control</button>
        </>,
      );
      if (style === "hamburger") fireEvent.click(screen.getByRole("button", { name: "Main Menu" }));
      await titlesReady();
      if (style === "merged") fireEvent.click(titles().getByRole("menuitem", { name: "File" }));
      const edit = titles().getByRole("menuitem", { name: "Edit" });
      fireEvent.pointerDown(edit);
      fireEvent.click(edit);
      await act(() => new Promise((resolve) => setTimeout(resolve)));
      expect(screen.getByRole("menu", { name: "Edit" })).toBeInTheDocument();
      fireEvent.pointerDown(screen.getByRole("button", { name: "Toolbar control" }));
      await act(() => new Promise((resolve) => setTimeout(resolve)));
      expect(screen.queryByRole("menu")).toBeNull();
    },
  );

  it("focuses the merged titles with lone Alt and navigates before opening", async () => {
    setStyle("merged");
    render(
      <>
        <button>Editor</button>
        <MainMenu />
      </>,
    );
    await titlesReady();
    const editor = screen.getByRole("button", { name: "Editor" });
    editor.focus();
    alt();
    expect(titles().getByRole("menuitem", { name: "File" })).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(titles().getByRole("menuitem", { name: "Edit" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(await screen.findByRole("menu", { name: "Edit" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(titles().getByRole("menuitem", { name: "Edit" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(editor).toHaveFocus();
  });

  it("returns focus on a second lone Alt", async () => {
    setStyle("merged");
    render(
      <>
        <button>Editor</button>
        <MainMenu />
      </>,
    );
    await titlesReady();
    const editor = screen.getByRole("button", { name: "Editor" });
    editor.focus();
    alt();
    expect(titles().getByRole("menuitem", { name: "File" })).toHaveFocus();
    alt();
    expect(editor).toHaveFocus();
    alt();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(editor).toHaveFocus();
  });

  it("does not reopen a title's menu after the titles collapse and return", async () => {
    setStyle("merged");
    render(<MainMenu />);
    await titlesReady();
    fireEvent.click(titles().getByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByRole("menu", { name: "Edit" })).toBeInTheDocument();
    act(() => {
      available = 100;
      resize();
    });
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => {
      available = 500;
      resize();
    });
    expect(screen.getByRole("menubar")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps leading titles and puts only the remaining menus behind the chevron", async () => {
    available = 100;
    setStyle("merged");
    render(<MainMenu />);
    await titlesReady();
    const file = titles().getByRole("menuitem", { name: "File" });
    const more = titles().getByRole("menuitem", { name: "Main Menu" });
    expect(titles().queryByRole("menuitem", { name: "Edit" })).toBeNull();
    alt();
    expect(file).toHaveFocus();
    fireEvent.keyDown(file, { key: "ArrowRight" });
    expect(more).toHaveFocus();
    fireEvent.keyDown(more, { key: "ArrowDown" });
    const root = await screen.findByRole("menu", { name: "Main Menu" });
    expect(within(root).queryByRole("menuitem", { name: /File/ })).toBeNull();
    expect(within(root).getByRole("menuitem", { name: /Edit/ })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(await screen.findByRole("menu", { name: "File" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(await screen.findByRole("menu", { name: "Main Menu" })).toBeInTheDocument();
    act(() => {
      available = 500;
      resize();
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(titles().getByRole("menuitem", { name: "Edit" })).toHaveFocus();
    expect(titles().queryByRole("menuitem", { name: "Main Menu" })).toBeNull();
  });

  it("shows the titles in the separate toolbar row, which never collapses to the button", async () => {
    act(() => useProject.setState({ settings: { appearance: { mainMenuStyle: "toolbar" } } as Settings }));
    render(<MainMenu row />);
    await titlesReady();
    expect(screen.queryByRole("button", { name: "Main Menu" })).toBeNull();
    fireEvent.click(titles().getByRole("menuitem", { name: "File" }));
    expect(await screen.findByRole("menu", { name: "File" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("menubar")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Main Menu" })).toBeNull();
  });

  it("keeps the hamburger button in a title bar whose menu has its own row", () => {
    act(() => useProject.setState({ settings: { appearance: { mainMenuStyle: "toolbar" } } as Settings }));
    render(<MainMenu />);
    expect(screen.getByRole("button", { name: "Main Menu" })).toBeInTheDocument();
  });

  it("applies the setting immediately and restores toolbar visibility when switching from an expanded hamburger", async () => {
    const expanded = vi.fn();
    render(<MainMenu onExpandedChange={expanded} />);
    fireEvent.click(screen.getByRole("button", { name: "Main Menu" }));
    await screen.findByRole("menu");
    expect(expanded).toHaveBeenLastCalledWith(true);
    act(() => setStyle("merged"));
    await screen.findByRole("menubar");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(expanded).toHaveBeenLastCalledWith(false);
    act(() => setStyle("hamburger"));
    expect(screen.queryByRole("menubar")).toBeNull();
    expect(screen.getByRole("button", { name: "Main Menu" })).toBeInTheDocument();
  });
});

it.each(["windows", "linux"] as const)("renders toggle and widget checks in the %s main menu", async (os) => {
  const platform = usePlatform.getState();
  usePlatform.setState({ os, framelessTitleBar: true, overlayTitleBar: false });
  const off = registerActions([
    { id: "view.toggleToolbar", title: "Toolbar", toggled: () => true, run: () => {} },
    { id: "view.toggleStatusBarWidget", title: "Status Bar Widget", run: () => {} },
  ]);
  vi.mocked(commands.menuModel).mockResolvedValue([
    {
      kind: "submenu",
      id: "view",
      label: "View",
      children: [
        { kind: "action", id: "view.toggleToolbar", label: "Toolbar", hint: null, arg: null, checked: null },
        {
          kind: "action",
          id: "view.toggleStatusBarWidget",
          label: "Memory Indicator",
          hint: null,
          arg: "memory",
          checked: false,
        },
      ],
    },
  ]);
  try {
    render(<MainMenu />);
    fireEvent.click(screen.getByRole("button", { name: "Main Menu" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Toolbar" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemcheckbox", { name: "Memory Indicator" })).toHaveAttribute("aria-checked", "false");
  } finally {
    off();
    usePlatform.setState(platform);
  }
});

it("shows Recompile '<file>.java' when a Java file is active and disabled Recompile otherwise", async () => {
  const off = registerActions([
    {
      id: "build.compileFile",
      title: "Recompile",
      when: "projectOpen",
      enabled: ({ ctx }) => typeof ctx.editorPath === "string" && ctx.editorPath.endsWith(".java"),
      run: () => {},
    },
  ]);
  vi.mocked(commands.menuModel).mockResolvedValue([
    {
      kind: "submenu",
      id: "build",
      label: "Build",
      children: [{ kind: "action", id: "build.compileFile", label: "Recompile", hint: null, arg: null, checked: null }],
    },
  ]);
  setContext("projectOpen", true);
  setContext("editorPath", "/p/src/Main.java");
  setStyle("merged");
  try {
    render(<MainMenu />);
    await titlesReady();
    fireEvent.click(titles().getByRole("menuitem", { name: "Build" }));
    const activeItem = await screen.findByRole("menuitem", { name: /Recompile 'Main\.java'/ });
    expect(activeItem).not.toHaveAttribute("aria-disabled", "true");

    act(() => setContext("editorPath", "/p/pom.xml"));
    const disabledItem = await screen.findByRole("menuitem", { name: /^Recompile/ });
    expect(disabledItem).toHaveAttribute("aria-disabled", "true");
  } finally {
    off();
    clearContext("projectOpen");
    clearContext("editorPath");
  }
});
