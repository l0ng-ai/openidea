import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { registerActions, type Action } from "@/platform/actions";
import { vimActionEntries, VimActionListOverlay } from "../ActionList";
import { closeVimActionList, showVimActionList } from "../actionListState";

const writeClipboard = vi.fn(async (_text: string) => {});

vi.mock("@/platform/clipboard", () => ({
  readClipboardPlainText: vi.fn(async () => ""),
  writeClipboardText: (text: string) => writeClipboard(text),
}));

describe("vimActionEntries", () => {
  const actions = new Map<string, Action>([
    ["vcs.merge", { id: "vcs.merge", title: "Merge…", category: "Git", keywords: ["merge branch"], run: () => {} }],
    ["vcs.pull", { id: "vcs.pull", title: "Pull…", category: "Git", run: () => {} }],
    ["vcs.rebase", { id: "vcs.rebase", title: "Rebase…", category: "Git", run: () => {} }],
    ["vcs.branches", { id: "vcs.branches", title: "Branches…", category: "Git", run: () => {} }],
    ["file.save", { id: "file.save", title: "Save All", category: "File", run: () => {} }],
    ["hidden.internal", { id: "hidden.internal", title: "Internal", hidden: true, run: () => {} }],
    ["hidden.keymap", { id: "hidden.keymap", title: "Copy", hidden: true, keymap: true, run: () => {} }],
  ]);
  const bindings: Array<[string, string]> = [
    ["Meta+S", "file.save"],
    ["Ctrl+Shift+`", "vcs.branches"],
  ];

  it("includes actions without shortcuts, pairs mapped IDEA ids, and skips internal hidden actions", () => {
    const entries = vimActionEntries(actions, bindings);
    expect(entries.map((e) => e.id)).toEqual([
      "file.save",
      "hidden.keymap",
      "vcs.branches",
      "vcs.merge",
      "vcs.pull",
      "vcs.rebase",
    ]);
    expect(entries.find((e) => e.id === "vcs.merge")).toMatchObject({
      id: "vcs.merge",
      title: "Merge…",
      category: "Git",
      shortcuts: [],
    });
    expect(entries.find((e) => e.id === "vcs.branches")).toMatchObject({
      id: "vcs.branches",
      ideaIds: ["Git.Branches"],
      title: "Branches…",
      category: "Git",
    });
    expect(entries.find((e) => e.id === "file.save")).toMatchObject({
      ideaIds: ["SaveAll"],
      shortcuts: ["⌘S"],
    });
  });

  it("filters case-insensitively by OpenIDEA id, IDEA id, title, shortcut, and multiple terms", () => {
    expect(vimActionEntries(actions, bindings, "Git.Branches").map((e) => e.id)).toEqual(["vcs.branches"]);
    expect(vimActionEntries(actions, bindings, "vcs.rebase").map((e) => e.id)).toEqual(["vcs.rebase"]);
    expect(vimActionEntries(actions, bindings, "git pull").map((e) => e.id)).toEqual(["vcs.pull"]);
    expect(vimActionEntries(actions, bindings, "⌘S").map((e) => e.id)).toEqual(["file.save"]);
    expect(vimActionEntries(actions, bindings, "nonexistent")).toEqual([]);
  });
});

describe("VimActionListOverlay", () => {
  const ran: string[] = [];
  let dispose = () => {};

  beforeEach(() => {
    ran.length = 0;
    writeClipboard.mockClear();
    closeVimActionList();
    dispose = registerActions([
      { id: "vcs.merge", title: "Merge…", category: "Git", run: () => void ran.push("vcs.merge") },
      { id: "vcs.pull", title: "Pull…", category: "Git", run: () => void ran.push("vcs.pull") },
      { id: "vcs.rebase", title: "Rebase…", category: "Git", run: () => void ran.push("vcs.rebase") },
    ]);
  });

  afterEach(() => {
    closeVimActionList();
    dispose();
  });

  it("opens pre-filtered, navigates with arrow keys, copies ID on Enter, and runs on Run Action", async () => {
    const user = userEvent.setup();
    render(<VimActionListOverlay />);

    act(() => showVimActionList("vcs."));
    expect(await screen.findByRole("dialog", { name: "Vim Action List" })).toBeInTheDocument();

    const search = screen.getByRole("combobox", { name: "Filter by action ID, IDEA ID, name, or shortcut" });
    expect(search).toHaveValue("vcs.");
    expect(search).toHaveFocus();

    await user.keyboard("{ArrowDown}{Enter}");
    expect(writeClipboard).toHaveBeenCalledWith("vcs.pull");
    expect(screen.getByText("Copied vcs.pull")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Run Action" }));
    expect(screen.queryByRole("dialog", { name: "Vim Action List" })).not.toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 0));
    expect(ran).toEqual(["vcs.pull"]);
  });

  it("closes on Escape", async () => {
    const user = userEvent.setup();
    render(<VimActionListOverlay />);

    act(() => showVimActionList());
    expect(await screen.findByRole("dialog", { name: "Vim Action List" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Vim Action List" })).not.toBeInTheDocument();
  });
});
