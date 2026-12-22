import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { clearContext, getContext, setContext } from "@/platform/context";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { applyKeymapSettings } from "@/platform/keymap";
import {
  buildQuickListMenuItems,
  newQuickListId,
  QUICK_LIST_SEPARATOR,
  quickListActionId,
  quickListToAction,
  showQuickList,
  validateQuickLists,
  type QuickListValid,
} from "./quickLists";
import { ContextMenuHost, hideContextMenu } from "@/ui";

afterEach(() => {
  hideContextMenu();
  clearContext("editorTextFocus");
  clearContext("vcsAvailable");
  _resetI18nForTests();
});

describe("validateQuickLists", () => {
  it("normalizes malformed entries, deduplicates ids, and keeps typed names", () => {
    expect(validateQuickLists(null)).toEqual([]);
    expect(
      validateQuickLists([
        "bad",
        { name: "My Tools", description: "Refactorings", actions: ["editor.format", "", 42, "-", "vcs.commit"] },
        { id: "my-tools", name: "Second", actions: ["file.save"] },
        { id: "custom", name: "  Trailing space ", description: 123, actions: "not-array" },
      ]),
    ).toEqual([
      { id: "my-tools", name: "My Tools", description: "Refactorings", actions: ["editor.format", "-", "vcs.commit"] },
      { id: "my-tools-2", name: "Second", description: "", actions: ["file.save"] },
      { id: "custom", name: "  Trailing space ", description: "", actions: [] },
    ]);
  });

  it("generates unique ids that never collide with existing lists", () => {
    const existing: QuickListValid[] = [{ id: "list-1", name: "One", description: "", actions: [] }];
    const id = newQuickListId(existing);
    expect(id.length).toBeGreaterThan(0);
    expect(id).not.toBe("list-1");
  });
});

describe("buildQuickListMenuItems & showQuickList", () => {
  it("preserves pre-popup context for editor-focused actions, trims redundant separators, and skips self-reference", async () => {
    const ran: string[] = [];
    const dispose = registerActions([
      {
        id: "test.editorFormat",
        title: "Format Document",
        icon: "edit",
        when: "editorTextFocus",
        run: () => void ran.push("format"),
      },
      {
        id: "test.gitOnly",
        title: "Git Action",
        visibleWhen: "vcsAvailable",
        run: () => void ran.push("git"),
      },
      {
        id: "test.alwaysOn",
        title: "Always Available",
        toggled: () => true,
        run: () => void ran.push("always"),
      },
    ]);
    applyKeymapSettings("intellij-macos", { "test.editorFormat": ["Alt+Shift+L"] });
    try {
      setContext("editorTextFocus", true);
      setContext("vcsAvailable", false);
      const snapshot = getContext();
      // Simulate popup taking focus right after capture: editorTextFocus flips false.
      setContext("editorTextFocus", false);

      const list: QuickListValid = {
        id: "dev",
        name: "Dev Tools",
        description: "",
        actions: [
          QUICK_LIST_SEPARATOR,
          "test.editorFormat",
          QUICK_LIST_SEPARATOR,
          QUICK_LIST_SEPARATOR,
          "test.gitOnly",
          "test.missingPluginAction",
          quickListActionId("dev"),
          "test.alwaysOn",
          QUICK_LIST_SEPARATOR,
        ],
      };

      const items = buildQuickListMenuItems(list, snapshot);
      expect(items.map((it) => (it.kind === "separator" ? "-" : it.label))).toEqual([
        "Format Document",
        "-",
        "Always Available",
      ]);
      const first = items[0]!;
      expect(first.kind).toBeUndefined();
      if (first.kind !== "separator" && first.kind !== "header" && first.kind !== "action") {
        expect(first.disabled).toBe(false);
        expect(first.shortcut).toBeTruthy();
      }
      const third = items[2]!;
      if (third.kind !== "separator" && third.kind !== "header" && third.kind !== "action") {
        expect(third.checked).toBe(true);
      }

      // When focus returns to the editor before the deferred run executes, the action runs cleanly.
      setContext("editorTextFocus", true);
      if (first.kind !== "separator" && first.kind !== "header" && first.kind !== "action") {
        first.run?.();
      }
      await waitFor(() => expect(ran).toEqual(["format"]));
    } finally {
      dispose();
    }
  });

  it("shows a disabled placeholder when a quick list has no actions or none are available", () => {
    const empty: QuickListValid = { id: "e", name: "Empty", description: "", actions: [] };
    expect(buildQuickListMenuItems(empty)).toEqual([
      { id: "quicklist.empty", label: "No actions in this quick list", disabled: true },
    ]);

    const missing: QuickListValid = { id: "m", name: "Missing", description: "", actions: ["nonexistent.action"] };
    expect(buildQuickListMenuItems(missing)).toEqual([
      { id: "quicklist.empty", label: "No actions available", disabled: true },
    ]);
  });

  it("opens a centered numbered popup with verbatim user title and activates items by digit", async () => {
    const runFirst = vi.fn();
    const runSecond = vi.fn();
    const dispose = registerActions([
      { id: "test.first", title: "First Command", run: runFirst },
      { id: "test.second", title: "Second Command", run: runSecond },
    ]);
    try {
      await setLocale("zh");
      render(<ContextMenuHost />);
      // Even though "Edit" exists in zh.json ("编辑"), user-authored Quick List titles stay verbatim.
      const list: QuickListValid = {
        id: "edit-list",
        name: "Edit",
        description: "My editing shortcuts",
        actions: ["test.first", "-", "test.second"],
      };
      const action = quickListToAction(list);
      expect(action.id).toBe("quickList.edit-list");
      expect(action.verbatim).toBe(true);
      expect(action.keyWhen).toBe("!popupOpen");

      // Unnamed quick lists fall back to a localizable title (verbatim: false) so locale changes translate them.
      const unnamed = quickListToAction({ id: "blank", name: "   ", description: "", actions: [] });
      expect(unnamed.title).toBe("Untitled Quick List");
      expect(unnamed.verbatim).toBe(false);

      act(() => showQuickList(list));
      const menu = screen.getByRole("menu", { name: "Edit" });
      expect(menu).toBeInTheDocument();
      expect(screen.getByText("Edit")).toBeInTheDocument();
      expect(screen.queryByText("编辑")).not.toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: /First Command/ })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: /Second Command/ })).toBeInTheDocument();

      fireEvent.keyDown(menu, { key: "2" });
      await waitFor(() => expect(runSecond).toHaveBeenCalledTimes(1));
      expect(runFirst).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
