import { describe, expect, it } from "vitest";
import { joinPath, projectNameError } from "../NewProject";
import { applyImportedStorage, exportedStorage, isExported } from "../projectActions";

describe("File › New Project…", () => {
  it("validates the folder name", () => {
    expect(projectNameError("demo")).toBeNull();
    expect(projectNameError("  ")).toBe("Enter a project name");
    expect(projectNameError("a/b")).not.toBeNull();
    expect(projectNameError("..")).not.toBeNull();
  });

  it("joins the location and name with the location's separator", () => {
    expect(joinPath("/Users/me/Projects", " demo ")).toBe("/Users/me/Projects/demo");
    expect(joinPath("/Users/me/", "demo")).toBe("/Users/me/demo");
    expect(joinPath("C:\\Users\\me", "demo")).toBe("C:\\Users\\me\\demo");
  });
});

describe("Manage IDE Settings › Export Settings…", () => {
  it("exports templates, macros, layouts and IDE preferences, not per-project state", () => {
    const data: Record<string, string> = {
      "openidea.liveTemplates.v1": "[]",
      "openidea.fileTemplates.v1": '{"templates":{}}',
      "openidea.fileTemplates.v1.scheme:/p": '{"scheme":"project"}',
      "openidea.fileTemplates.v1.project:/p": '{"templates":{}}',
      "openidea.emmet.settings": '{"enabled":true}',
      "openidea.macros.v1": "{}",
      "openidea.toolWindowLayouts.v1": "{}",
      "openidea.stripes.v1": '{"left":{"width":56}}',
      "openidea.projectTree.options": '{"singleClickOpen":true}',
      "openidea.structure.options.v1": '{"sortAlpha":true}',
      "openidea.documentation": '{"openInPopup":true,"autoUpdate":false}',
      "openidea.externalDocs": '{"mappings":[{"prefix":"numpy","url":"https://numpy.org/{name}"}]}',
      "openidea.web.v1": '{"showBrowserPopup":false}',
      "openidea.vcs.logOptions": '{"showRootNames":true}',
      "openidea.rst.defaultMode": "split",
      "openidea.svg.defaultMode": "preview",
      "openidea.projectTree.expanded:/p": "[]",
      "openidea.runAnything.history.v1:/p": "[]",
    };
    const keys = Object.keys(data);
    const storage = {
      length: keys.length,
      key: (i: number) => keys[i] ?? null,
      getItem: (k: string) => data[k] ?? null,
    };
    expect(Object.keys(exportedStorage(storage)).sort()).toEqual([
      "openidea.documentation",
      "openidea.emmet.settings",
      "openidea.externalDocs",
      "openidea.fileTemplates.v1",
      "openidea.liveTemplates.v1",
      "openidea.macros.v1",
      "openidea.projectTree.options",
      "openidea.rst.defaultMode",
      "openidea.stripes.v1",
      "openidea.structure.options.v1",
      "openidea.svg.defaultMode",
      "openidea.toolWindowLayouts.v1",
      "openidea.vcs.logOptions",
      "openidea.web.v1",
    ]);
    expect(isExported("openidea.fileTemplates.v1.project:/p")).toBe(false);
    expect(isExported("openidea.fileTemplates.v1.scheme:/p")).toBe(false);
  });

  it("replaces exported IDE storage on import, clearing stale entries while keeping local state", () => {
    const map = new Map<string, string>([
      ["openidea.macros.v1", '{"saved":[{"name":"Old","steps":[]}]}'],
      ["openidea.toolWindowLayouts.v1", '{"layouts":[{"name":"Stale"}]}'],
      ["openidea.vim.v1", '{"enabled":true}'],
      ["openidea.documentation", '{"openInPopup":true}'],
      ["openidea.fileTemplates.v1.project:/p", '{"templates":{"custom":{}}}'],
      ["openidea.recentProjects", '["/p"]'],
    ]);
    const storage: Storage = {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      key: (i) => [...map.keys()][i] ?? null,
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
    };

    applyImportedStorage(
      {
        "openidea.macros.v1": '{"saved":[{"name":"Imported","steps":[]}]}',
        "openidea.web.v1": '{"showBrowserPopup":false}',
        "openidea.fileTemplates.v1.project:/other": '{"templates":{}}',
        "openidea.recentProjects": '["/malicious"]',
      },
      storage,
    );

    expect(map.get("openidea.macros.v1")).toBe('{"saved":[{"name":"Imported","steps":[]}]}');
    expect(map.get("openidea.web.v1")).toBe('{"showBrowserPopup":false}');
    // Exported keys absent from the imported bundle are cleared.
    expect(map.has("openidea.toolWindowLayouts.v1")).toBe(false);
    expect(map.has("openidea.vim.v1")).toBe(false);
    expect(map.has("openidea.documentation")).toBe(false);
    // Per-project and non-exported local keys are neither overwritten nor cleared.
    expect(map.get("openidea.fileTemplates.v1.project:/p")).toBe('{"templates":{"custom":{}}}');
    expect(map.has("openidea.fileTemplates.v1.project:/other")).toBe(false);
    expect(map.get("openidea.recentProjects")).toBe('["/p"]');
  });
});
