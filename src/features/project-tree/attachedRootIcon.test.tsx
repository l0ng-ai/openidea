import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { activate } from "./index";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { ProjectView } from "./ProjectView";
import { initProjectTree, useProjectTree } from "./store";
import type { ProjectType } from "@/ui/projectType";

const WORKSPACE = "/workspace";
const APP = "/code/app";
const PY = "/code/python-service";
const MAVEN = "/code/auth";

let dispose: () => void = () => {};

beforeEach(() => {
  setProjectFsForTests(
    new MemoryFs(
      {
        [`${APP}/README.md`]: "x",
        [`${PY}/pyproject.toml`]: "[project]\nname = 'python-service'\n",
        [`${PY}/main.py`]: "x",
        [`${MAVEN}/pom.xml`]: "x",
        [`${WORKSPACE}/.openidea/workspace.json`]: "{}",
      },
      WORKSPACE,
    ),
    WORKSPACE,
  );
  provideEditorService({ openFile: async () => {}, activePath: () => null } as unknown as EditorService);
  dispose = activate();
});

afterEach(() => {
  dispose();
  setProjectFsForTests(null);
});

const contentOf = (path: string) => document.querySelector(`[data-project-path="${path}"]`);
const iconOf = (path: string) => contentOf(path)?.getAttribute("data-project-icon");
const badgeOf = (path: string) => contentOf(path)?.getAttribute("data-project-type-badge");

function seedTypes(types: ReadonlyArray<readonly [string, ProjectType]>) {
  useProjectTree.setState({ projectTypes: new Map(types) });
}

describe("attached project root icons", () => {
  it("keeps a folder icon and a small Python badge on an attached Python root", async () => {
    initProjectTree(WORKSPACE, "Workspace", [APP, PY]);
    seedTypes([
      [APP, "node"],
      [PY, "python"],
    ]);
    render(<ProjectView />);
    const tree = screen.getByRole("tree", { name: "Project" });
    await waitFor(() => expect(contentOf(PY)).not.toBeNull());
    expect(within(tree).getByText("python-service")).toBeInTheDocument();

    expect(iconOf(PY)).toBe("module");
    expect(badgeOf(PY)).toBe("file-python");
    const badge = contentOf(PY)?.querySelector('[aria-label="Python"]');
    expect(badge).not.toBeNull();
    expect(badge).toHaveAttribute("width", "8");
    expect(badge).toHaveAttribute("height", "8");

    // Other file-type logos follow the same rule; they must not replace the folder.
    expect(iconOf(APP)).toBe("module");
    expect(badgeOf(APP)).toBe("file-npm");
  });

  it("still uses a dedicated Maven project icon on an attached Maven root", async () => {
    initProjectTree(WORKSPACE, "Workspace", [APP, MAVEN, PY]);
    seedTypes([
      [APP, "node"],
      [MAVEN, "maven"],
      [PY, "python"],
    ]);
    render(<ProjectView />);
    await waitFor(() => expect(contentOf(MAVEN)).not.toBeNull());
    expect(iconOf(MAVEN)).toBe("maven-project");
    expect(badgeOf(MAVEN)).toBeNull();
    expect(iconOf(PY)).toBe("module");
    expect(badgeOf(PY)).toBe("file-python");
  });

  it("does not badge a standalone Python project root", async () => {
    setProjectFsForTests(new MemoryFs({ [`${PY}/pyproject.toml`]: "[project]\nname = 'python-service'\n" }, PY), PY);
    initProjectTree(PY, "python-service");
    seedTypes([[PY, "python"]]);
    render(<ProjectView />);
    await waitFor(() => expect(contentOf(PY)).not.toBeNull());
    expect(iconOf(PY)).toBe("module");
    expect(badgeOf(PY)).toBeNull();
  });
});
