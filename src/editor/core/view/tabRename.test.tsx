import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { registerEditorKind } from "@/workbench/contributions";
import { requestTabRename, useTabRename, useTabs } from "../controller";
import type { Tab } from "../model/tabs";
import { EditorAreaView } from "./EditorArea";

const hideAll = vi.hoisted(() => vi.fn(async () => false));
const ctrl = vi.hoisted(() => ({
  publishContext: vi.fn(),
  activate: vi.fn(),
  keepTab: vi.fn(),
  closeTab: vi.fn(),
  closeOthers: vi.fn(),
  togglePin: vi.fn(),
  detachTab: vi.fn(),
  canReturnTab: () => false,
  returnTab: vi.fn(),
  tabMenu: () => [],
}));

vi.mock("../controller", async (original) => ({
  ...(await original<object>()),
  editorController: () => ctrl,
}));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: hideAll,
}));
vi.mock("./TextEditorHost", () => ({ TextEditorHost: () => null }));
vi.mock("./FindBar", () => ({ FindBar: () => null }));
vi.mock("./Banner", () => ({ EditorBanners: () => null, VirtualBanner: () => null }));
vi.mock("./StatusItems", () => ({ CodeBreadcrumbs: () => null }));

const rename = vi.fn();
const disposeKinds = [
  registerEditorKind({
    kind: "renamable",
    component: () => null,
    title: () => "Question",
    rename,
  }),
  registerEditorKind({
    kind: "prefixed-renamable",
    component: () => null,
    title: () => "Compare: Rate limiter",
    renameInitial: () => "Rate limiter",
    rename,
  }),
  registerEditorKind({ kind: "plain-tab", component: () => null, title: () => "Notes" }),
];
afterAll(() => disposeKinds.forEach((dispose) => dispose()));

const tab = (id: string, kind: string, preview = false): Tab => ({
  id,
  input: { kind, key: id },
  preview,
  pinned: false,
});

const original = useTabs.getState();

function show(tabs: Tab[] = [tab("session", "renamable"), tab("notes", "plain-tab")]) {
  act(() => {
    useTabRename.setState({ target: null });
    useTabs.setState({
      layout: { kind: "pane", paneId: "p1" },
      panes: { p1: { id: "p1", tabs, active: tabs[0]!.id, mru: tabs.map((t) => t.id) } },
      activePane: "p1",
      closed: [],
    });
  });
}

const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "New name" });

afterEach(() => {
  cleanup();
  rename.mockClear();
  hideAll.mockClear();
  ctrl.activate.mockClear();
  ctrl.keepTab.mockClear();
  useTabs.setState(original, true);
  useTabRename.setState({ target: null });
});

describe("renaming an editor tab", () => {
  it("opens from a rename request with the current title selected", () => {
    show();
    render(<EditorAreaView />);
    act(() => requestTabRename("p1", "session"));
    const input = field();
    expect(input.value).toBe("Question");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Question".length);
    expect(screen.getByRole("tab", { name: "Notes" })).toBeTruthy();
  });

  it("commits a trimmed name on Enter and a blank name as empty", () => {
    show();
    render(<EditorAreaView />);
    act(() => requestTabRename("p1", "session"));
    fireEvent.change(field(), { target: { value: "  Notes  " } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ kind: "renamable", key: "session" }), "Notes");
    expect(screen.queryByRole("textbox", { name: "New name" })).toBeNull();

    act(() => requestTabRename("p1", "session"));
    fireEvent.change(field(), { target: { value: "   " } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(rename).toHaveBeenLastCalledWith(expect.anything(), "");
  });

  it("cancels on Escape and when the name is unchanged", () => {
    show();
    render(<EditorAreaView />);
    act(() => requestTabRename("p1", "session"));
    fireEvent.change(field(), { target: { value: "Draft" } });
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(rename).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "New name" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Question" })).toBeTruthy();

    act(() => requestTabRename("p1", "session"));
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(rename).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "Question" })).toBeTruthy();
  });

  it("commits when the field loses focus", () => {
    show();
    render(<EditorAreaView />);
    act(() => requestTabRename("p1", "session"));
    fireEvent.change(field(), { target: { value: "Focused" } });
    fireEvent.blur(field());
    expect(rename).toHaveBeenCalledWith(expect.anything(), "Focused");
  });

  it("does not rename on double-click", () => {
    show();
    render(<EditorAreaView />);
    fireEvent.doubleClick(screen.getByRole("tab", { name: "Question" }));
    fireEvent.doubleClick(screen.getByRole("tab", { name: "Notes" }));
    expect(hideAll).toHaveBeenCalledWith("toolwindow.hideAll");
    expect(screen.queryByRole("textbox", { name: "New name" })).toBeNull();
    expect(rename).not.toHaveBeenCalled();
  });

  it("keeps a preview tab on double-click without renaming it", () => {
    show([tab("session", "renamable", true)]);
    render(<EditorAreaView />);
    fireEvent.doubleClick(screen.getByRole("tab", { name: "Question" }));
    expect(ctrl.keepTab).toHaveBeenCalledWith("p1", "session");
    expect(screen.queryByRole("textbox", { name: "New name" })).toBeNull();
  });

  it("pre-fills the rename field from renameInitial when provided", () => {
    show([tab("cmp", "prefixed-renamable")]);
    render(<EditorAreaView />);
    act(() => requestTabRename("p1", "cmp"));
    const input = field();
    expect(input.value).toBe("Rate limiter");
    fireEvent.change(input, { target: { value: "Observability plan" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(rename).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "prefixed-renamable", key: "cmp" }),
      "Observability plan",
    );
  });
});
