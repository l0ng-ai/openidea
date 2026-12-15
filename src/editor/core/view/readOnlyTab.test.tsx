import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { setLibraryRoots } from "@/editor/api";
import { useDocMeta } from "../model/document";
import { useTabs } from "../controller";
import type { Tab } from "../model/tabs";
import { EditorAreaView } from "./EditorArea";

vi.mock("../controller", async (original) => ({
  ...(await original<object>()),
  editorController: () => ({ publishContext: vi.fn(), tabMenu: () => [] }),
}));
vi.mock("./TextEditorHost", () => ({ TextEditorHost: () => null }));
vi.mock("./FindBar", () => ({ FindBar: () => null }));
vi.mock("./Banner", () => ({ EditorBanners: () => null, VirtualBanner: () => null }));
vi.mock("./StatusItems", () => ({ CodeBreadcrumbs: () => null }));

const LIB = "/p/lib.jar!";
const tab = (id: string, path: string): Tab => ({
  id,
  input: { kind: "file", key: id, path },
  preview: false,
  pinned: false,
});
const original = useTabs.getState();
let disposeRoots = () => {};

afterEach(() => {
  cleanup();
  disposeRoots();
  useTabs.setState(original, true);
  useDocMeta.setState({}, true);
});

describe("read-only badge on editor tabs", () => {
  it("marks library files with a lock, but leaves ordinary read-only files alone", () => {
    disposeRoots = setLibraryRoots("test", [LIB]);
    const tabs = [tab("lib", `${LIB}/x/A.class`), tab("own", "/p/A.java")];
    act(() => {
      useDocMeta.setState({
        [`${LIB}/x/A.class`]: { readOnly: true } as never,
        "/p/A.java": { readOnly: true } as never,
      });
      useTabs.setState({
        layout: { kind: "pane", paneId: "p1" },
        panes: { p1: { id: "p1", tabs, active: "lib", mru: ["lib"] } },
        activePane: "p1",
        closed: [],
      });
    });
    render(<EditorAreaView />);
    const locks = screen.getAllByLabelText("Read-only");
    expect(locks).toHaveLength(1);
    expect(locks[0]!.closest('[role="tab"]')?.textContent).toContain("A.class");
  });

  it("shows library sources as .class in the tab", () => {
    disposeRoots = setLibraryRoots("test", [LIB]);
    const path = `${LIB}/x/A.java`;
    act(() => {
      useTabs.setState({
        layout: { kind: "pane", paneId: "p1" },
        panes: { p1: { id: "p1", tabs: [tab("lib", path)], active: "lib", mru: ["lib"] } },
        activePane: "p1",
        closed: [],
      });
    });
    render(<EditorAreaView />);
    const label = screen.getAllByRole("tab")[0]!.textContent ?? "";
    expect(label).toContain("A.class");
    expect(label).not.toContain("A.java");
  });

  it("keeps genuine JDK src.zip sources as .java in the tab", () => {
    const JDK = "/jdk21/lib/src.zip!";
    disposeRoots = setLibraryRoots("test", [JDK]);
    const path = `${JDK}/java.base/java/lang/String.java`;
    act(() => {
      useTabs.setState({
        layout: { kind: "pane", paneId: "p1" },
        panes: { p1: { id: "p1", tabs: [tab("jdk", path)], active: "jdk", mru: ["jdk"] } },
        activePane: "p1",
        closed: [],
      });
    });
    render(<EditorAreaView />);
    const label = screen.getAllByRole("tab")[0]!.textContent ?? "";
    expect(label).toContain("String.java");
    expect(label).not.toContain("String.class");
  });
});
