import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FileMatches, SearchQuery, SearchSummary } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import type { ProjectInfo } from "@/bindings";
import { useProjectRoots } from "@/platform/projectRoots";
import { useFormFactor } from "@/platform/formFactor";
import type { ReplaceRequest } from "../find/replaceFlow";

const replaced: ReplaceRequest[] = [];
const confirms: unknown[] = [];
const queries: SearchQuery[] = [];
let validation: Promise<void> | null = null;
let search: ((onFile: (file: FileMatches) => void) => Promise<SearchSummary | null>) | null = null;
let confirmation: Promise<boolean> | null = null;

vi.mock("../find/windowStore", async (orig) => ({
  ...(await orig<typeof import("../find/windowStore")>()),
  ipcFindDeps: () => ({
    validate: async () => {
      await validation;
    },
    start: async (_id: number, query: SearchQuery, onFile: (f: FileMatches) => void) => {
      queries.push(query);
      if (search) return search(onFile);
      onFile({
        path: "/p/a.kt",
        relPath: "a.kt",
        matches: [
          { line: 1, text: "val order = 1", ranges: [[4, 9]], textOffset: 0 },
          { line: 4, text: "order()", ranges: [[0, 5]], textOffset: 0 },
        ],
      });
      onFile({
        path: "/p/b.kt",
        relPath: "b.kt",
        matches: [{ line: 0, text: "// order", ranges: [[3, 8]], textOffset: 0 }],
      });
      return null;
    },
    cancel: () => {},
    nextRequestId: () => 1,
  }),
}));
const validateReplacement = vi.hoisted(() => vi.fn(async (_query: SearchQuery, _replacement: string) => {}));
vi.mock("../find/replaceFlow", async (orig) => ({
  ...(await orig<typeof import("../find/replaceFlow")>()),
  validateReplacement,
  startReplace: (r: ReplaceRequest) => {
    replaced.push(r);
    const replacements = r.targets.reduce((n, t) => n + (t.only?.length ?? 0), 0);
    return {
      result: Promise.resolve({ files: r.targets.length, replacements, failed: 0, cancelled: false, elapsedMs: 0 }),
      cancel: () => {},
    };
  },
}));
vi.mock("@/workbench/messages", async (orig) => ({
  ...(await orig<typeof import("@/workbench/messages")>()),
  confirm: async (opts: unknown) => {
    confirms.push(opts);
    return confirmation ?? true;
  },
}));

const dialogOpen = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: (o: unknown) => dialogOpen(o) }));
vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const { commands, emitLocalIdeEvent } = await import("@/platform/ipc");
const { FindInFilesOverlay } = await import("../find/FindInFiles");
const {
  findHistory,
  hideFindPopup,
  rememberFindString,
  runFindPopupCommand,
  showFindPopup,
  useFindPopup,
  useProjectMasks,
} = await import("../find/store");

const { formatBinding } = await import("@/platform/keymap");
const { usePlatform } = await import("@/platform/platformInfo");

const settle = () => act(() => new Promise((r) => setTimeout(r, 250)));
const selectedRows = () =>
  within(screen.getByRole("listbox", { name: "Matches" }))
    .getAllByRole("option")
    .filter((o) => o.getAttribute("aria-selected") === "true");
const field = () => screen.getByLabelText("Text to find");

beforeEach(() => {
  replaced.length = 0;
  confirms.length = 0;
  queries.length = 0;
  localStorage.clear();
  validation = null;
  search = null;
  confirmation = null;
  validateReplacement.mockReset();
  validateReplacement.mockResolvedValue(undefined);
  useFindPopup.setState({
    pattern: "",
    caseSensitive: false,
    wholeWord: false,
    isRegex: false,
    scopeTab: "project",
    mask: "",
    pinned: false,
    maskEnabled: false,
    preserveCase: false,
    context: "any",
    replacement: "",
    newTab: false,
  });
});

afterEach(() => {
  act(() => {
    hideFindPopup();
    useProject.setState({ project: null });
    useFormFactor.setState({ formFactor: "desktop", touch: false });
  });
});

describe("Find in Files popup", () => {
  it("reruns the current search once when ignore rules change", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    expect(screen.getByRole("listbox", { name: "Matches" })).toHaveTextContent("a.kt");
    const run = vi.fn(async () => null);
    search = run;
    act(() => emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], ignoreRules: ["/p"] }));
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("a.kt")).not.toBeInTheDocument();
  });

  it("⇧↓ extends the selection; ↵ in Replace mode replaces the selected rows", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "order" }));
    await settle();
    fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "item" } });
    fireEvent.keyDown(field(), { key: "ArrowDown", shiftKey: true });
    expect(selectedRows()).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Replace 2 Occurrences" })).toBeEnabled();
    fireEvent.keyDown(field(), { key: "Enter" });
    await settle();
    expect(replaced).toHaveLength(1);
    expect(replaced[0]!.targets).toEqual([
      {
        path: "/p/a.kt",
        only: [
          { line: 1, col: 4 },
          { line: 4, col: 0 },
        ],
        found: [
          { line: 1, text: "val order = 1", ranges: [[4, 9]], textOffset: 0 },
          { line: 4, text: "order()", ranges: [[0, 5]], textOffset: 0 },
        ],
      },
    ]);
    // The next row still to replace is selected.
    expect(selectedRows().map((o) => o.textContent)).toEqual([expect.stringContaining("b.kt")]);
  });

  it("⌘-click toggles rows into the selection", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    const options = within(screen.getByRole("listbox", { name: "Matches" })).getAllByRole("option");
    fireEvent.click(options[2]!, { metaKey: true, ctrlKey: true, detail: 1 });
    expect(selectedRows()).toHaveLength(2);
    fireEvent.click(options[1]!, { detail: 1 });
    expect(selectedRows()).toHaveLength(1);
  });

  it("⇧⌥↵ replaces all, asking first only when several files are affected", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "order" }));
    await settle();
    fireEvent.keyDown(field(), { key: "Enter", shiftKey: true, altKey: true });
    await settle();
    expect(confirms).toHaveLength(1);
    expect(replaced[0]!.targets.map((t) => t.path)).toEqual(["/p/a.kt", "/p/b.kt"]);
  });

  // #4083: once the search hit its limit, Replace All asks and replaces every match in the scope.
  it.each([
    { name: "one file", files: 1, limitHit: false, asks: false, allInScope: false },
    { name: "one file at the limit", files: 1, limitHit: true, asks: true, allInScope: true },
    { name: "two files", files: 2, limitHit: false, asks: true, allInScope: false },
    { name: "two files at the limit", files: 2, limitHit: true, asks: true, allInScope: true },
  ])("Replace All: $name", async ({ files, limitHit, asks, allInScope }) => {
    search = async (onFile) => {
      for (const name of ["repeated.txt", "other.txt"].slice(0, files)) {
        onFile({
          path: `/p/${name}`,
          relPath: name,
          matches: [0, 1].map((line) => ({ line, text: "CAP_PROBE", ranges: [[0, 9]], textOffset: 0 })),
        });
      }
      return { files, matches: files * 2, limitHit, cancelled: false, elapsedMs: 0 };
    };
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "CAP_PROBE" }));
    await settle();
    fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "CAP_CHANGED" } });
    // Replace Selected (↵) takes the first row only; Replace All leaves it alone afterwards.
    fireEvent.keyDown(field(), { key: "Enter" });
    await settle();
    const found = [{ line: 0, text: "CAP_PROBE", ranges: [[0, 9]], textOffset: 0 }];
    expect(replaced[0]!.targets).toEqual([{ path: "/p/repeated.txt", only: [{ line: 0, col: 0 }], found }]);
    fireEvent.click(screen.getByRole("button", { name: "Replace All" }));
    await settle();
    expect(confirms).toHaveLength(asks ? 1 : 0);
    if (asks) {
      expect(JSON.stringify(confirms[0])).toContain(allInScope ? "The search hit its limit" : "Replace ");
    }
    expect(replaced).toHaveLength(2);
    expect(!!replaced[1]!.allInScope).toBe(allInScope);
    expect(replaced[1]!.targets[0]).toEqual(
      allInScope
        ? { path: "/p/repeated.txt", skip: [{ line: 0, col: 0 }] }
        : { path: "/p/repeated.txt", only: [{ line: 1, col: 0 }], found: [{ ...found[0], line: 1 }] },
    );
  });

  it("⌥ mnemonics toggle Preserve Case and the file mask", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "order" }));
    await settle();
    fireEvent.keyDown(field(), { key: "é", code: "KeyE", altKey: true });
    expect(useFindPopup.getState().preserveCase).toBe(true);
    fireEvent.keyDown(field(), { key: "k", code: "KeyK", altKey: true });
    expect(useFindPopup.getState().maskEnabled).toBe(true);
  });

  it("the pin is a remembered toggle that keeps the popup open when a result is opened", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    const pin = screen.getByRole("button", { name: "Pin Window" });
    fireEvent.click(pin);
    expect(pin).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("openidea.search.findPinned.v1")).toBe("true");
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(useFindPopup.getState().open).toBe(true);
    expect(screen.getByRole("button", { name: "Open in Find Window" })).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => showFindPopup(false, { query: "order" }));
    expect(screen.getByRole("dialog")).not.toHaveAttribute("aria-modal");
  });

  it.each([false, true])("allows editor focus only while pinned (replace=%s)", async (replace) => {
    render(
      <>
        <div className="cm-editor">
          <input aria-label="Workbench input" />
        </div>
        <FindInFilesOverlay />
      </>,
    );
    const workbench = screen.getByLabelText("Workbench input");
    workbench.focus();
    act(() => showFindPopup(replace, { query: "order" }));
    await settle();
    const dialog = screen.getByRole("dialog");
    const pin = screen.getByRole("button", { name: "Pin Window" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    fireEvent.click(pin);
    expect(dialog).not.toHaveAttribute("aria-modal");
    workbench.focus();
    expect(workbench).toHaveFocus();
    expect(dialog).toBeInTheDocument();
    fireEvent.click(pin);
    expect(dialog).toHaveAttribute("aria-modal", "true");
    workbench.focus();
    expect(field()).toHaveFocus();
    fireEvent.pointerDown(dialog.parentElement!);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => showFindPopup(replace, { query: "order" }));
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes when focus leaves it for an editor, not when a closing menu refocuses the editor", async () => {
    render(
      <>
        <button type="button">Menu item</button>
        <div className="cm-editor">
          <input aria-label="Editor input" />
        </div>
        <FindInFilesOverlay />
      </>,
    );
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    const editor = screen.getByLabelText("Editor input");
    fireEvent.focusIn(editor, { relatedTarget: screen.getByRole("button", { name: "Menu item" }) });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.focusIn(editor, { relatedTarget: field() });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Escape in a list opened from the pinned popup closes only the list", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    act(() => useFindPopup.setState({ pinned: true, scopeTab: "scope" }));
    fireEvent.click(screen.getByRole("button", { name: "Named scope" }));
    const option = screen.getByRole("option", { name: "Project Files" });
    fireEvent.keyDown(option, { key: "Escape" });
    expect(option).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("ignores a saved pin on phones", async () => {
    useFindPopup.setState({ pinned: true });
    useFormFactor.setState({ formFactor: "phone", touch: true });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
    expect(screen.queryByRole("button", { name: "Pin Window" })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("option")[0]!, { detail: 1 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => showFindPopup(false, { query: "order" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("find-next keys move the selection and ⌥↓ lists recent searches", async () => {
    rememberFindString("find", "older");
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    act(() => void runFindPopupCommand("nextResult"));
    act(() => void runFindPopupCommand("nextResult"));
    expect(selectedRows()[0]!.textContent).toContain("b.kt");
    act(() => void runFindPopupCommand("previousResult"));
    expect(selectedRows()[0]!.textContent).toContain("a.kt");
    act(() => void runFindPopupCommand("recentSearches"));
    expect(await screen.findByText("older")).toBeInTheDocument();
    act(() => hideFindPopup());
  });

  it("the Directory scope's browse button picks the folder, starting at the current one", async () => {
    dialogOpen.mockResolvedValue("/p/src/main");
    useFindPopup.setState({ scopeTab: "directory", directory: "/p/src" });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await settle();
    expect(dialogOpen).toHaveBeenCalledWith(expect.objectContaining({ directory: true, defaultPath: "/p/src" }));
    expect(useFindPopup.getState().directory).toBe("/p/src/main");
  });

  it.each([false, true])("waits for a directory instead of searching the project (replace=%s)", async (replace) => {
    useProject.setState({ project: { root: "/p", name: "p", trusted: true, isGit: false, settings: {} } });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(replace, { query: "order", directory: "/p" }));
    await settle();
    expect(queries.map((q) => q.scope)).toEqual([{ kind: "directory", path: "/p" }]);
    expect(screen.getByRole("listbox", { name: "Matches" })).toHaveTextContent("a.kt");

    const directory = screen.getByRole("textbox", { name: "Directory" });
    expect(directory).toHaveValue("/p");
    fireEvent.change(directory, { target: { value: "" } });
    expect(screen.queryByText("a.kt")).not.toBeInTheDocument();
    await settle();
    expect(queries).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "Directory" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Enter a directory to search")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open in Find Window" })).toBeDisabled();
    fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
    expect(useFindPopup.getState().open).toBe(true);
    if (replace) {
      expect(screen.getByRole("button", { name: "Replace All" })).toBeDisabled();
      expect(screen.getByRole("button", { name: /^Replace$/ })).toBeDisabled();
      fireEvent.keyDown(field(), { key: "Enter" });
      fireEvent.keyDown(field(), { key: "Enter", altKey: true, shiftKey: true });
      expect(replaced).toHaveLength(0);
      expect(confirms).toHaveLength(0);
    }

    fireEvent.change(directory, { target: { value: "   " } });
    await settle();
    expect(queries).toHaveLength(1);
    fireEvent.change(directory, { target: { value: "" } });
    act(() => hideFindPopup());
    act(() => showFindPopup(replace));
    await settle();
    expect(screen.getByRole("tab", { name: "Directory" })).toHaveAttribute("aria-selected", "true");
    expect(queries).toHaveLength(1);

    fireEvent.change(screen.getByRole("textbox", { name: "Directory" }), { target: { value: "src" } });
    await settle();
    expect(queries.at(-1)?.scope).toEqual({ kind: "directory", path: "/p/src" });
    fireEvent.click(screen.getByRole("tab", { name: "In Project" }));
    await settle();
    expect(queries.at(-1)?.scope).toEqual({ kind: "project" });
    expect(screen.getByRole("button", { name: "Open in Find Window" })).toBeEnabled();
  });

  it.each(["Match Case", "Words", "Regex"])("clicking %s keeps focus in the search field", async (name) => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    field().focus();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    screen.getByRole("button", { name }).dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it("clicking the file mask checkbox returns focus to the search field", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    const checkbox = screen.getByRole("checkbox", { name: "File mask:" });
    checkbox.focus();
    fireEvent.click(checkbox, { detail: 1 });
    expect(checkbox).toBeChecked();
    expect(field()).toHaveFocus();
  });

  it("toggling the file mask with Space keeps focus on the checkbox", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    const checkbox = screen.getByRole("checkbox", { name: "File mask:" });
    checkbox.focus();
    fireEvent.click(checkbox, { detail: 0 });
    expect(checkbox).toBeChecked();
    expect(checkbox).toHaveFocus();
  });

  it("clicking a scope tab keeps focus in the search field", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    screen.getByRole("tab", { name: "Module" }).dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole("tab", { name: "Module" }));
    expect(useFindPopup.getState().scopeTab).toBe("module");
  });

  it.each([
    ["file mask checkbox", () => screen.getByRole("checkbox", { name: "File mask:" })],
    ["file mask input", () => screen.getByLabelText("File mask")],
    ["search field", field],
  ] as const)("clicking a result with focus on the %s lets ↓ select the next result", async (_, control) => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    const rows = within(screen.getByRole("listbox", { name: "Matches" })).getAllByRole("option");
    control().focus();
    expect(control()).toHaveFocus();
    fireEvent.mouseDown(rows[1]!);
    fireEvent.click(rows[1]!, { detail: 1 });
    expect(selectedRows()[0]).toBe(rows[1]);
    expect.soft(field()).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(rows[2]).toHaveAttribute("aria-selected", "true");
  });

  it("clicking empty space in the results returns focus to the search field", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    screen.getByLabelText("File mask").focus();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    screen.getByRole("listbox", { name: "Matches" }).dispatchEvent(down);
    expect.soft(down.defaultPrevented).toBe(true);
    expect(field()).toHaveFocus();
  });

  it("clicking a result returns focus to the replacement field if it was last focused", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "order" }));
    await settle();
    const replace = screen.getByLabelText("Replace with");
    replace.focus();
    screen.getByRole("checkbox", { name: "File mask:" }).focus();
    const row = within(screen.getByRole("listbox", { name: "Matches" })).getAllByRole("option")[1]!;
    fireEvent.mouseDown(row);
    fireEvent.click(row, { detail: 1 });
    expect(replace).toHaveFocus();
  });

  it("closing remembers the search text", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(useFindPopup.getState().open).toBe(false);
    expect(findHistory("find")[0]).toBe("order");
  });
});

describe("outdated popup results", () => {
  // The results box, whether it holds the list or the empty text.
  const results = () => document.querySelector<HTMLElement>("[aria-busy]")!;
  const rowText = () =>
    within(screen.getByRole("listbox", { name: "Matches" }))
      .getAllByRole("option")
      .map((r) => r.textContent);

  it.each([false, true])(
    "marks retained rows immediately in replace=%s and waits for the first new file",
    async (replace) => {
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(replace, { query: "order" }));
      await settle();
      if (replace) fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "item" } });
      const oldRows = within(screen.getByRole("listbox", { name: "Matches" })).getAllByRole("option");
      let validate!: () => void;
      validation = new Promise<void>((r) => {
        validate = r;
      });
      let onFile!: (file: FileMatches) => void;
      let finish!: (summary: SearchSummary | null) => void;
      search = (callback) => {
        onFile = callback;
        return new Promise((r) => {
          finish = r;
        });
      };
      fireEvent.change(field(), { target: { value: "fresh" } });
      expect(results()).toHaveAttribute("data-stale", "true");
      expect(screen.getByText("Updating results…")).toBeInTheDocument();
      expect(within(results()).getAllByRole("option")).toEqual(oldRows);
      expect(results().querySelector("mark, del, ins")).toBeNull();
      expect(screen.queryByText("3 matches in 2 files")).not.toBeInTheDocument();
      await settle();
      expect(results()).toHaveAttribute("data-stale", "true");
      expect(rowText()).toHaveLength(3);
      await act(async () => validate());
      expect(results()).toHaveAttribute("data-stale", "true");
      expect(rowText()).toHaveLength(3);
      if (replace) expect(screen.getByRole("button", { name: "Replace" })).toBeDisabled();
      await act(async () =>
        onFile({
          path: "/p/fresh.kt",
          relPath: "fresh.kt",
          matches: [{ line: 0, text: "fresh", ranges: [[0, 5]], textOffset: 0 }],
        }),
      );
      expect(results()).not.toHaveAttribute("data-stale");
      expect(rowText()).toHaveLength(1);
      expect(screen.getByText("1 match in 1 file")).toBeInTheDocument();
      expect(results().querySelector("mark")).not.toBeNull();
      expect(results().querySelector("del, ins")).toBeNull();
      if (replace) expect(screen.getByRole("button", { name: "Replace" })).toBeEnabled();
      await act(async () => finish(null));
    },
  );

  it.each(["Replace", "Replace All", "Enter", "All shortcut", "All mnemonic"])(
    "blocks %s during debounce and validation",
    async (action) => {
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(true, { query: "order" }));
      await settle();
      validation = new Promise(() => {});
      fireEvent.change(field(), { target: { value: "ord" } });
      const invoke = () => {
        if (action === "Enter") fireEvent.keyDown(field(), { key: "Enter" });
        else if (action === "All shortcut") fireEvent.keyDown(field(), { key: "Enter", altKey: true, shiftKey: true });
        else if (action === "All mnemonic") fireEvent.keyDown(field(), { key: "a", code: "KeyA", altKey: true });
        else {
          const button = screen.getByRole("button", { name: action });
          expect(button).toBeDisabled();
          fireEvent.click(button);
        }
      };
      invoke();
      await settle();
      invoke();
      await act(async () => {});
      expect(replaced).toHaveLength(0);
      expect(confirms).toHaveLength(0);
    },
  );

  it.each([
    { caseSensitive: true },
    { wholeWord: true },
    { isRegex: true },
    { maskEnabled: true, mask: "*.ts" },
    { scopeTab: "directory" as const, directory: "/other" },
    { context: "inComments" as const },
  ])("invalidates when search options change: %j", async (patch) => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "order" }));
    await settle();
    act(() => useFindPopup.setState(patch));
    expect(results()).toHaveAttribute("data-stale", "true");
    expect(results().querySelector("mark, del, ins")).toBeNull();
    expect(screen.getByRole("button", { name: "Replace" })).toBeDisabled();
  });

  it("clears retained rows and the count when the new search finds nothing", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "order" }));
    await settle();
    let finish!: (summary: SearchSummary | null) => void;
    search = () =>
      new Promise((r) => {
        finish = r;
      });
    fireEvent.change(field(), { target: { value: "absent" } });
    await settle();
    expect(results()).toHaveAttribute("data-stale", "true");
    expect(rowText()).toHaveLength(3);
    await act(async () => finish(null));
    expect(results()).not.toHaveAttribute("data-stale");
    // IDEA's header shows a count only while something matches.
    expect(screen.queryByText(/\bmatch(es)? in\b/)).not.toBeInTheDocument();
    expect(screen.getByText("Nothing found")).toBeInTheDocument();
    expect(within(results()).queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Replace" })).toBeDisabled();
  });

  it.each([false, true])("keeps opening an outdated result available in replace=%s", async (replace) => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(replace, { query: "order" }));
    await settle();
    fireEvent.change(field(), { target: { value: "absent" } });
    if (replace) act(() => void runFindPopupCommand("openResult"));
    else fireEvent.keyDown(field(), { key: "Enter" });
    expect(useFindPopup.getState().open).toBe(false);
    expect(replaced).toHaveLength(0);
  });

  it("reports an invalid regex replacement at the field and replaces nothing until it is fixed", async () => {
    const message = "Invalid replacement: the pattern has no group 2";
    validateReplacement.mockImplementation(async (_query, replacement) => {
      if (replacement === "$2") throw new Error(message);
    });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "(order)" }));
    act(() => useFindPopup.setState({ replacement: "$2" }));
    await settle();
    await settle();
    expect(validateReplacement).not.toHaveBeenCalled();

    act(() => useFindPopup.setState({ isRegex: true }));
    await settle();
    await settle();
    const replace = screen.getByLabelText("Replace with");
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(replace).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Replace All" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Replace" })).toBeDisabled();
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.keyDown(field(), { key: "a", code: "KeyA", altKey: true });
    await settle();
    expect([replaced, confirms]).toEqual([[], []]);

    fireEvent.change(replace, { target: { value: "$1_new" } });
    await settle();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(replace).not.toHaveAttribute("aria-invalid");
    fireEvent.click(screen.getByRole("button", { name: "Replace All" }));
    await settle();
    expect(replaced).toHaveLength(1);
  });

  it("rejects Replace All if the query changes while confirmation is open", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "order" }));
    await settle();
    let confirm!: (ok: boolean) => void;
    confirmation = new Promise((r) => {
      confirm = r;
    });
    fireEvent.click(screen.getByRole("button", { name: "Replace All" }));
    expect(confirms).toHaveLength(1);
    fireEvent.change(field(), { target: { value: "ord" } });
    await settle();
    await act(async () => confirm(true));
    expect(replaced).toHaveLength(0);
  });
});

describe("footer, as IDEA", () => {
  it("remembers Open results in new tab and passes it on; ⌥B toggles it", () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    const box = screen.getByRole("checkbox", { name: "Open results in new tab" });
    expect(box).not.toBeChecked();
    fireEvent.keyDown(field(), { key: "b", code: "KeyB", altKey: true });
    expect(box).toBeChecked();
    expect(localStorage.getItem("openidea.search.findNewTab.v1")).toBe("true");
    fireEvent.click(box);
    expect(useFindPopup.getState().newTab).toBe(false);
  });

  it("keeps OpenIDEA's Replace preview: a diff in place of the code preview", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    expect(screen.queryByRole("checkbox", { name: "Preview" })).not.toBeInTheDocument();
    act(() => showFindPopup(true, { query: "order" }));
    await settle();
    expect(screen.getByRole("region", { name: "Preview" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Preview" }));
    expect(screen.queryByRole("region", { name: "Preview" })).not.toBeInTheDocument();
  });

  it("names the result keys only for a multi-line query", () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    expect(screen.queryByText(/to select usages$/)).not.toBeInTheDocument();
    fireEvent.change(field(), { target: { value: "order\nitem" } });
    expect(screen.getByText(/^Use .+ and .+ to select usages$/)).toBeInTheDocument();
  });
});

describe("mnemonics, as IDEA", () => {
  it("⌥P / ⌥M / ⌥D / ⌥S pick the scope tab, whose letter is underlined off macOS", () => {
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "linux" });
    try {
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(false, { query: "order" }));
      expect(screen.getByRole("tab", { name: "In Project" }).querySelector("u")?.textContent).toBe("P");
      for (const [code, tab] of [
        ["KeyD", "directory"],
        ["KeyS", "scope"],
        ["KeyM", "module"],
        ["KeyP", "project"],
      ] as const) {
        fireEvent.keyDown(field(), { key: code.slice(3).toLowerCase(), code, altKey: true });
        expect(useFindPopup.getState().scopeTab).toBe(tab);
      }
    } finally {
      usePlatform.setState({ os });
    }
  });
});

describe("file mask, as IDEA", () => {
  it("turned on with nothing typed takes the first suggestion", () => {
    useProjectMasks.setState({ masks: ["*.rs", "*.toml"] });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false));
    expect(screen.getByLabelText("File mask")).toHaveAttribute("placeholder", "*.rs");
    fireEvent.click(screen.getByRole("checkbox", { name: "File mask:" }));
    expect([useFindPopup.getState().maskEnabled, useFindPopup.getState().mask]).toEqual([true, "*.rs"]);
  });
});

describe("layout, as IDEA", () => {
  it("shows the preview only once something matches", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false));
    expect(screen.queryByRole("region", { name: "Preview" })).not.toBeInTheDocument();
    fireEvent.change(field(), { target: { value: "order" } });
    await settle();
    expect(screen.getByRole("region", { name: "Preview" })).toBeInTheDocument();
  });

  it("is resizable and opens at the size it was left at", () => {
    localStorage.setItem("openidea.search.findPopupSize.v1", JSON.stringify({ w: 700, h: 520 }));
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false));
    const dialog = screen.getByRole("dialog");
    expect([dialog.style.width, dialog.style.height]).toEqual(["700px", "520px"]);
    expect(within(dialog).getByRole("separator", { name: "Resize" })).toBeInTheDocument();
  });
});

describe("empty results, as IDEA", () => {
  const findNothing = () => {
    search = async () => null;
  };

  it("asks for a query while there is none", () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false));
    expect(screen.getByText("Type search query to find in files")).toBeInTheDocument();
  });

  it("names the one option in use and clears it", () => {
    useFindPopup.setState({ maskEnabled: true, mask: "*.rs" });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false));
    expect(screen.getByText("No search text entered.")).toBeInTheDocument();
    expect(screen.getByText("Search option used: File mask")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear option" }));
    expect(useFindPopup.getState().maskEnabled).toBe(false);
    expect(screen.getByText("Type search query to find in files")).toBeInTheDocument();
  });

  it("lists every option in use with its key, and ⇧⌥⌫ clears them all", async () => {
    findNothing();
    useFindPopup.setState({ caseSensitive: true, wholeWord: true, context: "inComments" });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "absent" }));
    await settle();
    expect(screen.getByText("Nothing found.")).toBeInTheDocument();
    expect(screen.getByText("Search options used:")).toBeInTheDocument();
    expect(
      screen.getByText(`Match Case ${formatBinding("Alt+C")} Words ${formatBinding("Alt+W")} Filter`),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear all options" })).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "Backspace", altKey: true, shiftKey: true });
    const s = useFindPopup.getState();
    expect([s.caseSensitive, s.wholeWord, s.isRegex, s.maskEnabled, s.context]).toEqual([
      false,
      false,
      false,
      false,
      "any",
    ]);
  });

  it("offers Search with Regex for a query that reads as one", async () => {
    findNothing();
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "fo+.*bar" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Search with Regex" }));
    expect(useFindPopup.getState().isRegex).toBe(true);
  });
});

describe("Find in Files module picker", () => {
  it("filters the modules by what is typed in the list", async () => {
    useProject.setState({
      project: {
        root: "/ws",
        name: "Workspace",
        trusted: true,
        isGit: false,
        workspace: { version: 1, name: "Workspace", projects: ["/ws/nb-api", "/ws/nb-core", "/ws/web"] },
      } as ProjectInfo,
    });
    useFindPopup.setState({ scopeTab: "module", module: "/ws/nb-api" });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "order" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Module" }));
    const list = screen.getByRole("listbox", { name: "Module" });
    fireEvent.change(screen.getByPlaceholderText("Search…"), { target: { value: "core" } });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["nb-core/ws/nb-core"]);
    fireEvent.keyDown(list, { key: "Escape" });
    useProject.setState({ project: null });
  });

  describe("function a result is in", () => {
    const extent = (name: string, from: number, to: number) => ({
      name,
      range: { start: { line: from, col: 0 }, end: { line: to, col: 1 } },
    });
    const functionsIn = (byPath: Record<string, ReturnType<typeof extent>[]>) =>
      vi
        .spyOn(commands, "syntaxFunctions")
        .mockImplementation(async (path) =>
          byPath[path]
            ? { status: "ok", data: byPath[path] }
            : { status: "error", error: { kind: "notFound", message: path } as never },
        );
    const rowTexts = () =>
      within(screen.getByRole("listbox", { name: "Matches" }))
        .getAllByRole("option")
        .map((o) => o.textContent);
    afterEach(() => vi.restoreAllMocks());

    it("names it beside the file and leaves other results as they are", async () => {
      const asked = functionsIn({ "/p/a.kt": [extent("place", 3, 6)] });
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(false, { query: "order" }));
      await waitFor(() => expect(rowTexts()).toEqual(["val order = 1a.kt 2", "order()placea.kt 5", "// orderb.kt 1"]));
      // Once per file, however many of its results are shown.
      expect(asked.mock.calls.map(([path]) => path).sort()).toEqual(["/p/a.kt", "/p/b.kt"]);
    });

    it("asks again in a new search, keeping the last names until the answer", async () => {
      const asked = functionsIn({ "/p/a.kt": [extent("place", 3, 6)] });
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(false, { query: "order" }));
      await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
      expect(rowTexts()[1]).toBe("order()placea.kt 5");
      asked.mockClear();
      let answer!: (functions: ReturnType<typeof extent>[]) => void;
      asked.mockImplementation(() => new Promise((resolve) => (answer = (data) => resolve({ status: "ok", data }))));
      search = async (onFile) => {
        onFile({
          path: "/p/a.kt",
          relPath: "a.kt",
          matches: [{ line: 4, text: "order()", ranges: [[0, 5]], textOffset: 0 }],
        });
        return null;
      };
      fireEvent.change(field(), { target: { value: "orde" } });
      await waitFor(() => expect(asked).toHaveBeenCalled());
      expect(rowTexts()).toEqual(["order()placea.kt 5"]);
      await act(async () => answer([extent("submit", 3, 6)]));
      expect(rowTexts()).toEqual(["order()submita.kt 5"]);
    });

    it("keeps the last names when a file can't be read", async () => {
      const asked = functionsIn({ "/p/a.kt": [extent("place", 3, 6)] });
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(false, { query: "order" }));
      await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
      expect(rowTexts()[1]).toBe("order()placea.kt 5");
      asked.mockClear();
      asked.mockResolvedValue({ status: "error", error: { kind: "io", message: "gone" } as never });
      fireEvent.change(field(), { target: { value: "orde" } });
      await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
      await settle();
      expect(rowTexts()[1]).toBe("order()placea.kt 5");
    });

    it("is left out on a phone", async () => {
      useFormFactor.setState({ formFactor: "phone", touch: true });
      const asked = functionsIn({ "/p/a.kt": [extent("place", 3, 6)] });
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(false, { query: "order" }));
      await settle();
      await settle();
      expect(rowTexts()[1]).toBe("order()a.kt 5");
      expect(asked).not.toHaveBeenCalled();
    });
  });

  it("shows module names as written in Chinese and translates only the unnamed project", async () => {
    const { _resetI18nForTests, setLocale, tx } = await import("@/platform/i18n");
    await setLocale("zh");
    try {
      // Precondition: the zh catalog translates these words, so a translated label would differ.
      expect(tx("dev")).not.toBe("dev");
      expect(tx("Project")).not.toBe("Project");
      useFindPopup.setState({ scopeTab: "module", module: "" });
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(false, { query: "order" }));
      await settle();
      const picker = screen.getByRole("button", { name: tx("Module") });
      expect(picker).toHaveTextContent(tx("Project"));

      act(() => {
        useProject.setState({
          project: {
            root: "/ws",
            name: "Workspace",
            trusted: true,
            isGit: false,
            workspace: { version: 1, name: "Workspace", projects: ["/ws/dev", "/ws/test"] },
          } as ProjectInfo,
        });
        useFindPopup.setState({ module: "/ws/dev" });
      });
      expect(picker).toHaveTextContent(/^dev$/);
      fireEvent.click(picker);
      expect(
        within(screen.getByRole("listbox", { name: tx("Module") }))
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["dev/ws/dev", "test/ws/test"]);
      fireEvent.keyDown(screen.getByRole("listbox", { name: tx("Module") }), { key: "Escape" });

      // A module detected inside a project shows its project-relative folder as the detail.
      act(() => {
        useProject.setState({ project: { root: "/p", name: "p", trusted: true, isGit: false } as ProjectInfo });
        useProjectRoots.setState({
          root: "/p",
          detected: [{ path: "/p/test/src", kind: "source", detectedFrom: "test/pom.xml" }] as never,
        });
        useFindPopup.setState({ module: "test" });
      });
      expect(picker).toHaveTextContent(/^test$/);
      fireEvent.click(picker);
      expect(
        within(screen.getByRole("listbox", { name: tx("Module") }))
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["p", "testtest"]);
    } finally {
      useProjectRoots.setState({ root: null, detected: [] });
      _resetI18nForTests();
    }
  });
});

describe("streaming results into the Find popup", () => {
  const F = 2000;
  const BATCHES = 40;

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const streamFile = (i: number): FileMatches => {
    const dir = i % 9 === 0 ? "" : `src/pkg${i % 13}/sub${i % 4}`;
    const relPath = `${dir ? `${dir}/` : ""}${i % 5 === 0 ? "File" : "file"}${i}.ts`;
    return {
      path: `/proj/${relPath}`,
      relPath,
      matches: [
        { line: 1, text: `  needle ${i}`, ranges: [[2, 8]], textOffset: 0 },
        {
          line: 4 + (i % 3),
          text: "needle needle",
          ranges: [
            [0, 6],
            [7, 13],
          ],
          textOffset: 0,
        },
      ],
    };
  };

  /** Files whose `matches` list counts how often a consumer reads it, i.e. how often a file is processed. */
  const counted = (reads: { n: number }) =>
    Array.from({ length: F }, (_, i) => {
      const { matches, ...rest } = streamFile(i);
      return Object.defineProperty({ ...rest } as FileMatches, "matches", {
        get() {
          reads.n++;
          return matches;
        },
        enumerable: true,
      });
    });

  it("processes each streamed file a bounded number of times, not once per update", async () => {
    const reads = { n: 0 };
    const all = counted(reads);
    let push!: (f: FileMatches) => void;
    let finish!: (s: SearchSummary | null) => void;
    search = (onFile) =>
      new Promise<SearchSummary | null>((resolve) => {
        push = onFile;
        finish = resolve;
      });
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(false, { query: "needle" }));
    // The popup debounces the search before starting it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(push).toBeDefined();

    for (let b = 0; b < BATCHES; b++) {
      // oxlint-disable-next-line no-await-in-loop -- batches are ordered; each timer advance flushes this batch's render before the next is pushed
      await act(async () => {
        for (const f of all.slice((b * F) / BATCHES, ((b + 1) * F) / BATCHES)) push(f);
        await vi.advanceTimersByTimeAsync(60);
      });
    }
    await act(async () => {
      finish({ files: F, matches: F * 3, limitHit: false, cancelled: false, elapsedMs: 1 });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText(/6.?000 matches in 2.?000 files/)).toBeInTheDocument();
    // Counting matches and building rows read each file's matches once each; rebuilding the rows on
    // every one of the 40 updates would read them about 20 times each.
    expect(reads.n).toBeLessThanOrEqual(3 * F);
  });
});
