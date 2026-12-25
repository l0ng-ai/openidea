import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const executeAction = vi.fn(async (..._args: unknown[]) => true);
vi.mock("@/platform/actions", () => ({ executeAction }));
vi.mock("../controller", () => ({
  editorController: () => ({ openFile: vi.fn(async () => {}) }),
  useEditorStatus: () => null,
}));
const entry = (name: string) => ({
  name,
  path: `/p/${name}`,
  kind: "file",
  size: 1,
  mtimeMs: 0,
  ignored: false,
  excluded: false,
  hidden: false,
});
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: async (value: unknown) => value,
  commands: {
    fsReadDir: async (path: string) =>
      path === "/q" ? [{ ...entry("lib"), path: "/q/lib", kind: "dir" }] : [entry("a.txt"), entry("b.txt")],
  },
}));

const { NavChildrenPopup } = await import("./NavBarPopup");

async function mount() {
  const anchor = document.createElement("button");
  document.body.appendChild(anchor);
  render(<NavChildrenPopup segment={{ kind: "dir", path: "/p", label: "p" }} anchor={anchor} onClose={vi.fn()} />);
  await act(async () => {});
  return screen.getByRole("listbox", { name: "p" });
}

describe("deleting from the navigation bar", () => {
  beforeEach(() => executeAction.mockClear());

  it("runs Delete… on the selected file", async () => {
    const list = await mount();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Delete" });
    await act(async () => {});
    expect(executeAction).toHaveBeenCalledWith("project.deletePaths", ["/p/b.txt"]);
  });

  it("leaves the key to speed search while it has text", async () => {
    const list = await mount();
    fireEvent.keyDown(list, { key: "b" });
    fireEvent.keyDown(list, { key: "Delete" });
    await act(async () => {});
    expect(executeAction).not.toHaveBeenCalled();
    fireEvent.keyDown(list, { key: "Escape" });
    fireEvent.keyDown(list, { key: "Delete" });
    await act(async () => {});
    expect(executeAction).toHaveBeenCalledWith("project.deletePaths", ["/p/a.txt"]);
  });

  it("marks rows with Shift+arrows and deletes them together; shifting back unmarks", async () => {
    const list = await mount();
    fireEvent.keyDown(list, { key: "ArrowDown", shiftKey: true });
    const marked = () => screen.getAllByRole("option").map((o) => o.getAttribute("aria-selected"));
    expect(marked()).toEqual(["true", "true"]);
    fireEvent.keyDown(list, { key: "ArrowUp", shiftKey: true });
    expect(marked()).toEqual(["true", "false"]);
    fireEvent.keyDown(list, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(list, { key: "Delete" });
    await act(async () => {});
    expect(executeAction).toHaveBeenCalledWith("project.deletePaths", ["/p/a.txt", "/p/b.txt"]);
  });

  it("drops the marks on a plain arrow", async () => {
    const list = await mount();
    fireEvent.keyDown(list, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(list, { key: "ArrowUp" });
    fireEvent.keyDown(list, { key: "Delete" });
    await act(async () => {});
    expect(executeAction).toHaveBeenCalledWith("project.deletePaths", ["/p/a.txt"]);
  });
});

describe("a folder in the navigation bar's list", () => {
  it("opens on the first click, and a second press reveals it in the Project view", async () => {
    executeAction.mockClear();
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    const onClose = vi.fn();
    render(<NavChildrenPopup segment={{ kind: "dir", path: "/q", label: "q" }} anchor={anchor} onClose={onClose} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("option", { name: "lib" }), { detail: 1 });
    await act(async () => {});
    expect(screen.getByRole("listbox", { name: "lib" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // The folder's row is gone: the second press lands elsewhere.
    fireEvent.mouseDown(document.body, { detail: 2 });
    expect(onClose).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(executeAction).toHaveBeenCalledWith("navigate.selectInProjectView", "/q/lib"));

    // Only that press: a later double-click reveals nothing.
    executeAction.mockClear();
    fireEvent.mouseDown(document.body, { detail: 2 });
    await act(async () => {});
    expect(executeAction).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
