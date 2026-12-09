import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { setFileIconTheme, type FileIconTheme } from "@/ui/icons";
import { useProject } from "@/platform/project";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { activate } from "./index";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { ProjectView } from "./ProjectView";
import { initProjectTree, setViewOption, useProjectTree } from "./store";

const { ROOT, MAIN, TEST, KINDS } = vi.hoisted(() => {
  const ROOT = "/w/acme";
  const MAIN = `${ROOT}/src/main/java`;
  const TEST = `${ROOT}/src/test/java`;
  const KINDS: Record<string, { kind: "class" | "interface"; springBoot?: boolean }> = {
    [`${MAIN}/Foo.kt`]: { kind: "class" },
    [`${MAIN}/Api.java`]: { kind: "interface" },
    [`${MAIN}/App.java`]: { kind: "class", springBoot: true },
    [`${TEST}/FooTest.java`]: { kind: "class" },
  };
  return { ROOT, MAIN, TEST, KINDS };
});
// The batch that loads declarations is covered in filePresentation.cache.test.tsx.
vi.mock("@/ui/filePresentation", async (original) => ({
  ...(await original<typeof import("@/ui/filePresentation")>()),
  useJvmPresentation: (path: string) =>
    KINDS[path] && { springBoot: false, runnable: false, deprecated: false, ...KINDS[path] },
}));

const initialSettings = useProject.getState().settings;
let dispose: () => void;

const theme = (fileIconsForCode: boolean): FileIconTheme => ({
  file: (name) => (name.endsWith(".kt") ? "ext:t/kotlin" : name.endsWith(".java") ? "ext:t/java" : null),
  folder: () => null,
  fileIconsForCode,
});

beforeEach(() => {
  const fs = new MemoryFs(Object.fromEntries(Object.keys(KINDS).map((path) => [path, "x"])), ROOT);
  setProjectFsForTests(fs, ROOT);
  provideEditorService({ openFile: vi.fn(), activePath: () => null } as unknown as EditorService);
  dispose = activate();
  useProject.setState({
    settings: { projectStructure: { sourceRoots: ["src/main/java"], testRoots: ["src/test/java"] } },
  });
  initProjectTree(ROOT, "acme");
  setViewOption("compact", false);
  useProjectTree.setState({
    expanded: new Set([ROOT, `${ROOT}/src`, `${ROOT}/src/main`, `${ROOT}/src/test`, MAIN, TEST]),
  });
});

afterEach(() => {
  act(() => setFileIconTheme(null));
  dispose();
  useProject.setState({ settings: initialSettings });
  setProjectFsForTests(null);
});

const rowOf = (tree: HTMLElement, path: string) => tree.querySelector(`[data-project-path="${path}"]`);
const setup = async () => {
  render(<ProjectView />);
  const tree = screen.getByRole("tree", { name: "Project" });
  await waitFor(() => expect(rowOf(tree, `${MAIN}/Foo.kt`)).toBeTruthy());
  return tree;
};

describe("Project tree code element icons", () => {
  it("keeps the code element icons without an icon theme", async () => {
    const tree = await setup();
    await waitFor(() => expect(rowOf(tree, `${MAIN}/Api.java`)).toHaveAttribute("data-project-icon", "interface"));
    expect(rowOf(tree, `${MAIN}/Foo.kt`)).toHaveAttribute("data-project-icon", "kotlin-class");
    expect(rowOf(tree, `${MAIN}/App.java`)).toHaveAttribute("data-project-icon", "spring-boot");
    expect(rowOf(tree, `${TEST}/FooTest.java`)).toHaveAttribute("data-project-icon", "jvm-test");
    expect(tree.querySelector("[data-project-code-badge]")).toBeNull();
  });

  it("keeps them while the theme's option is off", async () => {
    act(() => setFileIconTheme(theme(false)));
    const tree = await setup();
    await waitFor(() => expect(rowOf(tree, `${MAIN}/Api.java`)).toHaveAttribute("data-project-icon", "interface"));
    expect(tree.querySelector("[data-project-code-badge]")).toBeNull();
  });

  it("shows the theme's file icon with the element kind as a badge when the option is on", async () => {
    act(() => setFileIconTheme(theme(true)));
    const tree = await setup();
    await waitFor(() =>
      expect(rowOf(tree, `${MAIN}/Api.java`)).toHaveAttribute("data-project-code-badge", "interface"),
    );
    expect(rowOf(tree, `${MAIN}/Api.java`)).toHaveAttribute("data-project-icon", "ext:t/java");
    expect(rowOf(tree, `${MAIN}/Foo.kt`)).toHaveAttribute("data-project-icon", "ext:t/kotlin");
    expect(rowOf(tree, `${MAIN}/Foo.kt`)).toHaveAttribute("data-project-code-badge", "kotlin-class");
    expect(rowOf(tree, `${MAIN}/App.java`)).toHaveAttribute("data-project-icon", "ext:t/java");
    expect(rowOf(tree, `${MAIN}/App.java`)).toHaveAttribute("data-project-code-badge", "spring-boot");
    expect(rowOf(tree, `${TEST}/FooTest.java`)).toHaveAttribute("data-project-icon", "ext:t/java");
    expect(rowOf(tree, `${TEST}/FooTest.java`)).toHaveAttribute("data-project-code-badge", "jvm-test");
    expect(rowOf(tree, `${MAIN}`)).not.toHaveAttribute("data-project-code-badge");
  });

  it("draws the badge in the icon stack and drops it when the option is turned off", async () => {
    act(() => setFileIconTheme(theme(true)));
    const tree = await setup();
    await waitFor(() =>
      expect(rowOf(tree, `${MAIN}/Api.java`)).toHaveAttribute("data-project-code-badge", "interface"),
    );
    expect(rowOf(tree, `${MAIN}/Api.java`)!.querySelectorAll("svg, img").length).toBe(2);
    act(() => setFileIconTheme(theme(false)));
    await waitFor(() => expect(rowOf(tree, `${MAIN}/Api.java`)).toHaveAttribute("data-project-icon", "interface"));
    expect(tree.querySelector("[data-project-code-badge]")).toBeNull();
  });
});
