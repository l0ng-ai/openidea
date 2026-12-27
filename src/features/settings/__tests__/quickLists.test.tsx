import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { allActions, registerActions } from "@/platform/actions";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { installKeyboardDispatcher } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { quickListActionId } from "../quickLists";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { useSettingsPages } from "@/workbench/contributions";
import { PageContext } from "../components/context";
import { groupPath } from "../keymap/groups";
import { KeymapPage } from "../keymap/KeymapPage";
import { breadcrumb, buildPageTree } from "../model/pages";
import {
  applySettings,
  closeSettings,
  openSettings,
  resetPage,
  stage,
  stagedValue,
  useSettingsDialog,
} from "../model/staging";
import { QuickListsEditor } from "../pages/QuickListsBody";
import { registerBuiltinPages } from "../pages/registry";
import { trackRuntimeSettings } from "../runtime";
import { settingsSearchEntries } from "../searchIndex";

let disposeActions = () => {};

beforeEach(() => {
  useProject.setState({ project: null, settings: null });
  disposeActions = registerActions([
    { id: "test.alpha", title: "Alpha Command", category: "Code", icon: "edit", run: vi.fn() },
    { id: "test.beta", title: "Beta Command", category: "Tools", icon: "run", run: vi.fn() },
  ]);
  openSettings("quickLists");
});

afterEach(() => {
  hideContextMenu();
  closeSettings();
  disposeActions();
  _resetI18nForTests();
});

const QUICK_LISTS_CTX = { pageId: "quickLists", scope: "global" as const };
const KEYMAP_CTX = { pageId: "keymap", scope: "global" as const };

function renderInPage(ctx: typeof QUICK_LISTS_CTX | typeof KEYMAP_CTX, node: React.ReactElement) {
  return render(<PageContext.Provider value={ctx}>{node}</PageContext.Provider>);
}

describe("Settings › Appearance & Behavior › Quick Lists", () => {
  it("registers under Appearance & Behavior and is indexed by Search Everywhere", async () => {
    const dispose = registerBuiltinPages({ updates: false });
    try {
      const tree = buildPageTree(useSettingsPages.getState().pages.values());
      expect(breadcrumb(tree, "quickLists")).toEqual(["Appearance & Behavior", "Quick Lists"]);
      const entries = await settingsSearchEntries();
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pageId: "quickLists",
            title: "Quick Lists",
            path: ["Appearance & Behavior"],
          }),
        ]),
      );
    } finally {
      dispose();
    }
  });

  it("creates, renames, adds actions and separators, reorders, and validates quick lists", async () => {
    renderInPage(QUICK_LISTS_CTX, <QuickListsEditor />);
    expect(screen.getByText(/Create a quick list/i)).toBeInTheDocument();

    const listsToolbar = screen.getByRole("toolbar", { name: "Quick lists" });
    fireEvent.click(within(listsToolbar).getByRole("button", { name: "Add" }));

    const nameInput = screen.getByLabelText("Display name") as HTMLInputElement;
    expect(nameInput).toHaveValue("Quick List");
    fireEvent.change(nameInput, { target: { value: "My Tools" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Daily helpers" } });

    const actionsToolbar = screen.getByRole("toolbar", { name: "Quick list actions" });
    fireEvent.click(within(actionsToolbar).getByRole("button", { name: "Add Action…" }));

    const dialog = screen.getByRole("dialog", { name: "Add Action" });
    const search = within(dialog).getByLabelText("Search actions");
    fireEvent.change(search, { target: { value: "Alpha" } });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(screen.queryByRole("dialog", { name: "Add Action" })).not.toBeInTheDocument();

    // Add a separator and a second action.
    fireEvent.click(within(actionsToolbar).getByRole("button", { name: "Add Separator" }));
    fireEvent.click(within(actionsToolbar).getByRole("button", { name: "Add Action…" }));
    const dialog2 = screen.getByRole("dialog", { name: "Add Action" });
    const search2 = within(dialog2).getByLabelText("Search actions");
    fireEvent.change(search2, { target: { value: "Beta" } });
    fireEvent.click(within(dialog2).getByRole("button", { name: "OK" }));

    let staged = stagedValue(useSettingsDialog.getState(), "global", "quickLists") as Array<{
      id: string;
      name: string;
      description: string;
      actions: string[];
    }>;
    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatchObject({
      name: "My Tools",
      description: "Daily helpers",
      actions: ["test.alpha", "-", "test.beta"],
    });

    // Move Beta up above the separator.
    fireEvent.click(within(actionsToolbar).getByRole("button", { name: "Move Up" }));
    staged = stagedValue(useSettingsDialog.getState(), "global", "quickLists") as typeof staged;
    expect(staged[0]!.actions).toEqual(["test.alpha", "test.beta", "-"]);

    // Duplicate name validation alert (case-insensitive freshQuickListName avoids immediate clash).
    fireEvent.click(within(listsToolbar).getByRole("button", { name: "Add" }));
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "My Tools" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Another quick list already has this name.");

    // Empty name validation alert.
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "   " } });
    expect(screen.getByRole("alert")).toHaveTextContent("Display name cannot be empty.");
  });

  it("preserves per-page Reset independence, prunes deleted quick list shortcuts on Apply, and never swallows dead chord prefixes", async () => {
    const actionId = quickListActionId("doomed");
    useProject.setState({
      settings: {
        keymap: "intellij-windows",
        keymapOverrides: { [actionId]: ["Alt+A Alt+B"], "test.alpha": ["Alt+C"] },
        customKeymaps: {
          "custom-1": {
            name: "Custom",
            parent: "intellij-windows",
            overrides: { [actionId]: ["Alt+Z"], "test.beta": ["Alt+D"] },
          },
        },
        quickLists: [{ id: "doomed", name: "Doomed", description: "", actions: ["test.alpha"] }],
        actionAbbreviations: { [actionId]: ["ql"], "test.alpha": ["a"] },
      } as never,
    });
    openSettings("quickLists");
    // Stage an unrelated Keymap edit first, then delete the Quick List and click Reset on Quick Lists.
    stage("keymap", "global", "keymapOverrides", { [actionId]: ["Alt+A Alt+B"], "test.alpha": ["Alt+X"] });
    renderInPage(QUICK_LISTS_CTX, <QuickListsEditor />);
    const listsToolbar = screen.getByRole("toolbar", { name: "Quick lists" });
    fireEvent.click(within(listsToolbar).getByRole("button", { name: "Remove" }));
    expect(stagedValue(useSettingsDialog.getState(), "global", "quickLists")).toEqual([]);

    // Resetting Quick Lists must leave the staged Keymap edit intact.
    act(() => resetPage("quickLists"));
    expect(stagedValue(useSettingsDialog.getState(), "global", "keymapOverrides")).toEqual({
      [actionId]: ["Alt+A Alt+B"],
      "test.alpha": ["Alt+X"],
    });

    // Now delete the Quick List again and Apply: orphaned bindings are pruned atomically on Apply.
    fireEvent.click(within(listsToolbar).getByRole("button", { name: "Remove" }));
    const saved = new Map<string, unknown>();
    const ok = await applySettings({
      backend: true,
      set: async (_scope, key, json) => {
        saved.set(key, JSON.parse(json));
        return useProject.getState().settings!;
      },
      setSecret: async () => {},
      reload: async () => {},
    });
    expect(ok).toBe(true);
    expect(saved.get("quickLists")).toEqual([]);
    expect(saved.get("keymapOverrides")).toEqual({ "test.alpha": ["Alt+X"] });
    expect(saved.get("customKeymaps")).toEqual({
      "custom-1": { name: "Custom", parent: "intellij-windows", overrides: { "test.beta": ["Alt+D"] } },
    });
    expect(saved.get("actionAbbreviations")).toEqual({ "test.alpha": ["a"] });

    // Even if a dead chord override remains in settings.toml after quickLists is empty,
    // the keyboard dispatcher must not swallow its prefix.
    useProject.setState({
      settings: {
        keymap: "intellij-windows",
        keymapOverrides: { [actionId]: ["Alt+A Alt+B"] },
        quickLists: [],
      } as never,
    });
    const stopRuntime = trackRuntimeSettings();
    const stopKeys = installKeyboardDispatcher(window);
    try {
      const ev = new KeyboardEvent("keydown", { key: "a", code: "KeyA", altKey: true, cancelable: true });
      window.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    } finally {
      stopKeys();
      stopRuntime();
    }
  });

  it("shows staged quick lists immediately in Settings › Keymap under Quick Lists across locales", async () => {
    const view = renderInPage(QUICK_LISTS_CTX, <QuickListsEditor />);
    const listsToolbar = screen.getByRole("toolbar", { name: "Quick lists" });
    fireEvent.click(within(listsToolbar).getByRole("button", { name: "Add" }));
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Refactor Menu" } });

    // Switch directly to Keymap without clicking Apply first.
    view.rerender(
      <PageContext.Provider value={KEYMAP_CTX}>
        <KeymapPage />
      </PageContext.Provider>,
    );

    const search = screen.getByLabelText("Search actions");
    fireEvent.change(search, { target: { value: "Refactor Menu" } });
    expect(screen.getByRole("treeitem", { name: /Quick Lists/ })).toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: /Refactor Menu/ })).toBeInTheDocument();

    // Verify groupPath stays under Quick Lists in zh locale too.
    await setLocale("zh");
    expect(groupPath({ id: quickListActionId("abc"), category: "快速列表" })).toEqual(["Quick Lists"]);
  });

  it("registers quick list actions via trackRuntimeSettings and opens the popup on the bound Alt+A shortcut", async () => {
    const runAlpha = vi.fn();
    const disposeExtra = registerActions([{ id: "test.bound", title: "Bound Action", run: runAlpha }]);
    const listId = "my-list";
    const actionId = quickListActionId(listId);
    useProject.setState({
      settings: {
        keymap: "intellij-windows",
        keymapOverrides: { [actionId]: ["Alt+A"] },
        quickLists: [{ id: listId, name: "Daily Actions", description: "", actions: ["test.bound"] }],
      } as never,
    });

    const stopRuntime = trackRuntimeSettings();
    const stopKeys = installKeyboardDispatcher(window);
    try {
      expect(allActions().some((a) => a.id === actionId)).toBe(true);
      render(<ContextMenuHost />);

      fireEvent.keyDown(window, { key: "a", code: "KeyA", altKey: true });
      const menu = await screen.findByRole("menu", { name: "Daily Actions" });
      expect(menu).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: /Bound Action/ })).toBeInTheDocument();

      fireEvent.keyDown(menu, { key: "1" });
      await waitFor(() => expect(runAlpha).toHaveBeenCalledTimes(1));

      // Removing the quick list from settings unregisters its action.
      act(() => {
        useProject.setState({
          settings: {
            keymap: "intellij-windows",
            keymapOverrides: { [actionId]: ["Alt+A"] },
            quickLists: [],
          } as never,
        });
      });
      expect(allActions().some((a) => a.id === actionId)).toBe(false);
    } finally {
      stopKeys();
      stopRuntime();
      disposeExtra();
    }
  });
});
