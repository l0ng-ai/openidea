import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { seedClassKinds } from "@/ui/classKinds";
import { registerProjectViewRoot } from "@/workbench/contributions";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { activate } from "./index";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { ProjectView } from "./ProjectView";
import { initProjectTree, selectModel, setExpanded, useProjectTree } from "./store";

const WORKSPACE = "/workspace";
const JAR = "/m2/csv.jar!";
const PKG = `${JAR}/com/acme`;
const OUTER = `${PKG}/CSV.class`;
let dispose = () => {};
let disposeRoot = () => {};

beforeEach(() => {
  setProjectFsForTests(
    new MemoryFs(
      {
        [`${WORKSPACE}/README.md`]: "x",
        [OUTER]: "x",
        [`${PKG}/CSV$Builder.class`]: "x",
        [`${PKG}/CSV$Builder$Field.class`]: "x",
        [`${PKG}/CSV$Status.class`]: "x",
        [`${PKG}/CSV$1.class`]: "x",
      },
      WORKSPACE,
    ),
    WORKSPACE,
  );
  provideEditorService({ openFile: async () => {}, activePath: () => null } as unknown as EditorService);
  dispose = activate();
  disposeRoot = registerProjectViewRoot({
    id: "externalLibraries",
    label: "External Libraries",
    icon: "library",
    order: 5,
    readOnly: true,
    children: [
      {
        label: "Maven: com.acme:csv:1.0",
        icon: "folder-library",
        children: [{ label: "csv.jar", icon: "file-archive", path: JAR }],
      },
    ],
  });
});

afterEach(() => {
  disposeRoot();
  dispose();
  setProjectFsForTests(null);
});

describe("library class rows", () => {
  it("nests named inner classes and hides anonymous ones, with a lock badge on read-only rows", async () => {
    initProjectTree(WORKSPACE, "Workspace", [WORKSPACE]);
    render(<ProjectView />);
    await waitFor(() => expect(selectModel(useProjectTree.getState()).byKey.size).toBeGreaterThan(1));
    act(() => setExpanded(new Set([...selectModel(useProjectTree.getState()).byKey.keys()])));
    await waitFor(() => expect(selectModel(useProjectTree.getState()).keyOfPath.has(PKG)).toBe(true));
    act(() => setExpanded(new Set([...selectModel(useProjectTree.getState()).byKey.keys()])));
    const outerRow = await waitFor(() => {
      const row = document.querySelector(`[data-project-path="${OUTER}"]`);
      expect(row).not.toBeNull();
      return row as HTMLElement;
    });
    expect(outerRow.querySelector('[aria-label="Read-only"]')).not.toBeNull();

    const outerKey = selectModel(useProjectTree.getState()).keyOfPath.get(OUTER)!;
    act(() => setExpanded(new Set([...useProjectTree.getState().expanded, outerKey])));
    const builder = await waitFor(() => {
      const row = document.querySelector("[data-project-readonly]");
      expect(row?.textContent).toContain("Builder.class");
      return row as HTMLElement;
    });
    expect(builder.querySelector('[aria-label="Read-only"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("CSV$1.class");
  });

  it("icons a nested enum from its class bytes, not the outline's generic class kind", async () => {
    const STATUS = `${PKG}/CSV$Status.class`;
    // The outline labels many declarations "class"; the class file's access flags say enum.
    const disposeKinds = seedClassKinds([
      [STATUS, "enum"],
      [OUTER, "class"],
      [`${PKG}/CSV$Builder.class`, "class"],
    ]);
    try {
      initProjectTree(WORKSPACE, "Workspace", [WORKSPACE]);
      render(<ProjectView />);
      await waitFor(() => expect(selectModel(useProjectTree.getState()).byKey.size).toBeGreaterThan(1));
      act(() => setExpanded(new Set([...selectModel(useProjectTree.getState()).byKey.keys()])));
      await waitFor(() => expect(selectModel(useProjectTree.getState()).keyOfPath.has(PKG)).toBe(true));
      act(() => setExpanded(new Set([...selectModel(useProjectTree.getState()).byKey.keys()])));
      await waitFor(() => expect(document.querySelector(`[data-project-path="${OUTER}"]`)).not.toBeNull());
      const outerKey = selectModel(useProjectTree.getState()).keyOfPath.get(OUTER)!;
      act(() => setExpanded(new Set([...useProjectTree.getState().expanded, outerKey])));
      const status = await waitFor(() => {
        const rows = [...document.querySelectorAll("[data-project-readonly][data-project-icon]")];
        const row = rows.find((r) => r.textContent?.includes("Status.class"));
        expect(row).toBeTruthy();
        return row as HTMLElement;
      });
      expect(status.getAttribute("data-project-icon")).toBe("enum");
    } finally {
      disposeKinds();
    }
  });
});
