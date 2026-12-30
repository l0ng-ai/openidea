import { describe, expect, it, vi } from "vitest";
import {
  getFileDecoration,
  setFileDecorations,
  useFileDecorations,
  type DecorationSegment,
  type FileDecoration,
} from "./contributions";

describe("file decorations", () => {
  it("applies subtree decorations to everything below a folder", () => {
    setFileDecorations(
      "vcs",
      new Map([
        ["/p/nested", { color: "red", subtree: true, propagate: true }],
        ["/p/build", { faded: true, subtree: true }],
        ["/p/nested/own.txt", { color: "blue" }],
      ]),
    );
    expect(getFileDecoration("/p/nested/a/b.rs")?.color).toBe("red");
    expect(getFileDecoration("/p/nested/own.txt")?.color).toBe("blue");
    expect(getFileDecoration("/p/build/out/x.o")?.faded).toBe(true);
    expect(getFileDecoration("/p/src/main.rs")).toBeUndefined();
    expect(getFileDecoration("/p")?.color).toBe("red");
    setFileDecorations("vcs", new Map());
    expect(getFileDecoration("/p/nested/a/b.rs")).toBeUndefined();
  });

  it.each(["a.ts", "b.ts"])("keeps the VCS colour on ancestor folders when %s has an error", (file) => {
    const vcs = new Map([["/p/src/a.ts", { color: "blue", propagate: true }]]);
    setFileDecorations("vcs", vcs);
    setFileDecorations("problems", new Map([[`/p/src/${file}`, { error: true, propagate: true }]]));
    for (const dir of ["/p/src", "/p"]) {
      expect(getFileDecoration(dir)).toMatchObject({ color: "blue", error: true });
    }

    setFileDecorations("vcs", new Map());
    expect(getFileDecoration("/p/src")).toEqual({ error: true });
    setFileDecorations("vcs", vcs);
    setFileDecorations("problems", new Map());
    expect(getFileDecoration("/p/src")).toEqual({ color: "blue" });
    setFileDecorations("vcs", new Map());
  });

  it("keeps a plugin note next to the IDE's suffix instead of letting one replace the other", () => {
    setFileDecorations(
      "vcs-root-sync",
      new Map([["/p/core", { suffix: [{ text: "dev" }], suffixColor: "var(--git-local-branch)" }]]),
    );
    setFileDecorations(
      "plugin:shida.git-submodules",
      new Map([["/p/core", { suffix: [{ text: "↑1 ↓2 ✎3" }], tooltip: "/p/core" }]]),
    );
    const merged = getFileDecoration("/p/core");
    expect(merged?.suffix?.map((s) => s.text)).toEqual(["dev", "↑1 ↓2 ✎3"]);
    expect(merged?.suffixColor).toBe("var(--git-local-branch)");
    expect(merged?.tooltip).toBe("/p/core");
    // The same inputs give the same array: a fresh one per call would make a shallow subscriber re-render forever.
    expect(getFileDecoration("/p/core")?.suffix).toBe(merged?.suffix);
    setFileDecorations("vcs-root-sync", new Map());
    setFileDecorations("plugin:shida.git-submodules", new Map());
  });

  it("puts the plugin note after the IDE's part whichever provider arrives first", () => {
    setFileDecorations("plugin:shida.git-submodules", new Map([["/p/core", { suffix: [{ text: "note" }] }]]));
    setFileDecorations("vcs", new Map([["/p/core", { suffix: [{ text: "main" }] }]]));
    expect(getFileDecoration("/p/core")?.suffix?.map((s) => s.text)).toEqual(["main", "note"]);
    // A plugin note with no IDE part is unchanged.
    setFileDecorations("plugin:shida.git-submodules", new Map([["/p/only", { suffix: [{ text: "note" }] }]]));
    expect(getFileDecoration("/p/only")?.suffix?.map((s) => s.text)).toEqual(["note"]);
    setFileDecorations("vcs", new Map());
    setFileDecorations("plugin:shida.git-submodules", new Map());
  });

  it("leaves the state untouched when a provider republishes equal decorations", () => {
    const segment: DecorationSegment = {
      text: "main",
      icon: "vcs-outgoing",
      strike: true,
      label: "branch",
      color: "blue",
      fontWeight: "700",
      fontStyle: "italic",
      textDecoration: "underline",
      textDecorationThickness: "2px",
    };
    const decoration: FileDecoration = {
      color: "red",
      suffix: [segment],
      suffixColor: "var(--accent)",
      tint: "green",
      tabTitle: "Orders",
      pluginTabTitle: "Plugin Orders",
      pluginTabTooltip: "Orders tooltip",
      tabIcon: "db-postgres",
      label: "Alpha",
      icon: "file-text",
      badge: "3",
      tooltip: "3 errors",
      error: true,
      faded: true,
      propagate: true,
      subtree: true,
    };
    const publish = () => {
      setFileDecorations("noop-test", new Map([["/p/src/a.ts", { ...decoration, suffix: [{ ...segment }] }]]));
    };
    publish();
    const before = useFileDecorations.getState();
    const listener = vi.fn();
    const unsubscribe = useFileDecorations.subscribe(listener);
    try {
      publish();
      expect(useFileDecorations.getState()).toBe(before);
      expect(listener).not.toHaveBeenCalled();

      // A changed field is a real update.
      setFileDecorations("noop-test", new Map([["/p/src/a.ts", { ...decoration, badge: "4" }]]));
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useFileDecorations.getState()).not.toBe(before);
    } finally {
      unsubscribe();
      setFileDecorations("noop-test", new Map());
    }
  });

  it("treats a change in any decoration field as an update", () => {
    const segment: DecorationSegment = {
      text: "main",
      icon: "vcs-outgoing",
      strike: true,
      label: "branch",
      color: "blue",
      fontWeight: "700",
      fontStyle: "italic",
      textDecoration: "underline",
      textDecorationThickness: "2px",
    };
    const base: FileDecoration = {
      color: "red",
      suffix: [segment],
      suffixColor: "var(--accent)",
      tint: "green",
      tabTitle: "Orders",
      pluginTabTitle: "Plugin Orders",
      pluginTabTooltip: "Orders tooltip",
      tabIcon: "db-postgres",
      label: "Alpha",
      icon: "file-text",
      badge: "3",
      tooltip: "3 errors",
      error: true,
      faded: true,
      propagate: true,
      subtree: true,
    };
    const variants: FileDecoration[] = [
      { ...base, color: "other" },
      { ...base, suffix: [{ ...segment, text: "other" }] },
      { ...base, suffix: [{ ...segment, icon: "other" }] },
      { ...base, suffix: [{ ...segment, strike: false }] },
      { ...base, suffix: [{ ...segment, label: "other" }] },
      { ...base, suffix: [{ ...segment, color: "other" }] },
      { ...base, suffix: [{ ...segment, fontWeight: "400" }] },
      { ...base, suffix: [{ ...segment, fontStyle: "normal" }] },
      { ...base, suffix: [{ ...segment, textDecoration: "none" }] },
      { ...base, suffix: [{ ...segment, textDecorationThickness: "1px" }] },
      { ...base, suffixColor: "other" },
      { ...base, tint: "other" },
      { ...base, tabTitle: "other" },
      { ...base, pluginTabTitle: "other" },
      { ...base, pluginTabTooltip: "other" },
      { ...base, tabIcon: "other" },
      { ...base, label: "other" },
      { ...base, icon: "other" },
      { ...base, badge: "other" },
      { ...base, tooltip: "other" },
      { ...base, error: false },
      { ...base, faded: false },
      { ...base, propagate: false },
      { ...base, subtree: false },
    ];
    try {
      setFileDecorations("fields-test", new Map([["/p/a.ts", base]]));
      for (const variant of variants) {
        const before = useFileDecorations.getState();
        setFileDecorations("fields-test", new Map([["/p/a.ts", variant]]));
        expect(useFileDecorations.getState()).not.toBe(before);
        const back = useFileDecorations.getState();
        setFileDecorations("fields-test", new Map([["/p/a.ts", base]]));
        expect(useFileDecorations.getState()).not.toBe(back);
      }
    } finally {
      setFileDecorations("fields-test", new Map());
    }
  });

  it("adds ancestors for new error files without dropping existing folders", () => {
    setFileDecorations("problems", new Map([["/p/src/a.ts", { error: true, propagate: true }]]));
    const before = useFileDecorations.getState();
    const beforeFolders = before.folders.get("problems")!;
    setFileDecorations(
      "problems",
      new Map([
        ["/p/src/a.ts", { error: true, propagate: true }],
        ["/p/lib/deep/b.ts", { error: true, propagate: true }],
      ]),
    );
    const after = useFileDecorations.getState();
    const folders = after.folders.get("problems")!;
    expect(folders.get("/p/src")).toEqual({ error: true });
    expect(folders.get("/p/lib/deep")).toEqual({ error: true });
    expect(folders.get("/p/lib")).toEqual({ error: true });
    expect(folders.get("/p")).toEqual({ error: true });
    // The previous folders map is copied once, not mutated in place.
    expect(folders).not.toBe(beforeFolders);
    expect(beforeFolders.has("/p/lib")).toBe(false);
    expect(beforeFolders.has("/p")).toBe(true);
    // The empty subtrees map is reused.
    expect(after.subtrees.get("problems")).toBe(before.subtrees.get("problems"));
    expect(getFileDecoration("/p/lib/deep")).toEqual({ error: true });
    expect(getFileDecoration("/p/src/a.ts")).toEqual({ error: true, propagate: true });

    // A tooltip-only change reuses the folders and subtrees maps.
    setFileDecorations(
      "problems",
      new Map([
        ["/p/src/a.ts", { error: true, propagate: true, tooltip: "1 error" }],
        ["/p/lib/deep/b.ts", { error: true, propagate: true, tooltip: "1 error" }],
      ]),
    );
    expect(useFileDecorations.getState().folders.get("problems")).toBe(folders);
    expect(useFileDecorations.getState().subtrees.get("problems")).toBe(after.subtrees.get("problems"));
    setFileDecorations("problems", new Map());
  });

  it("keeps a shared folder when one of two error files is removed, matching a from-scratch rebuild", () => {
    setFileDecorations(
      "problems",
      new Map([
        ["/p/src/a.ts", { error: true, propagate: true }],
        ["/p/src/b.ts", { error: true, propagate: true }],
      ]),
    );
    setFileDecorations("problems", new Map([["/p/src/b.ts", { error: true, propagate: true }]]));
    expect(getFileDecoration("/p/src")).toEqual({ error: true });
    expect(getFileDecoration("/p")).toEqual({ error: true });
    expect(getFileDecoration("/p/src/a.ts")).toBeUndefined();
    expect(getFileDecoration("/p/src/b.ts")).toEqual({ error: true, propagate: true });

    const folders = useFileDecorations.getState().folders.get("problems")!;
    setFileDecorations("problems", new Map());
    setFileDecorations("problems", new Map([["/p/src/b.ts", { error: true, propagate: true }]]));
    expect(useFileDecorations.getState().folders.get("problems")).toEqual(folders);
    expect(useFileDecorations.getState().subtrees.get("problems")).toEqual(new Map());
    setFileDecorations("problems", new Map());
  });

  it("records labels separately from other fields and bumps labelRevision only when they change", () => {
    const revision = () => useFileDecorations.getState().labelRevision;
    const labelMap = () => useFileDecorations.getState().labels.get("label-test");

    let r = revision();
    setFileDecorations("label-test", new Map());
    expect(revision()).toBe(r);
    expect(labelMap()).toBeUndefined();

    // Problems, VCS and suffix/error-only decorations publish no labels.
    setFileDecorations("problems", new Map([["/p/a.ts", { error: true, propagate: true }]]));
    setFileDecorations("vcs", new Map([["/p/a.ts", { color: "red", propagate: true }]]));
    setFileDecorations("label-test", new Map([["/p/a.ts", { suffix: [{ text: "main" }] }]]));
    setFileDecorations("label-test", new Map([["/p/a.ts", { error: true }]]));
    expect(revision()).toBe(r);
    expect(labelMap()).toBeUndefined();

    // A label without `propagate` (a database console) is recorded and bumps.
    setFileDecorations("label-test", new Map([["/p/console", { label: "Orders" }]]));
    expect(revision()).toBe(r + 1);
    expect(labelMap()).toEqual(new Map([["/p/console", "Orders"]]));
    expect(useFileDecorations.getState().folders.get("label-test")?.size ?? 0).toBe(0);

    // Republishing identical labels keeps the stored map and the revision.
    r = revision();
    const stored = labelMap();
    setFileDecorations("label-test", new Map([["/p/console", { label: "Orders", icon: "db-postgres" }]]));
    expect(revision()).toBe(r);
    expect(labelMap()).toBe(stored);

    // Changing the label bumps.
    setFileDecorations("label-test", new Map([["/p/console", { label: "Customers" }]]));
    expect(revision()).toBe(r + 1);
    expect(labelMap()).toEqual(new Map([["/p/console", "Customers"]]));

    // Dropping the label bumps and removes the provider's label map.
    r = revision();
    setFileDecorations("label-test", new Map([["/p/console", { icon: "db-postgres" }]]));
    expect(revision()).toBe(r + 1);
    expect(labelMap()).toBeUndefined();

    setFileDecorations("problems", new Map());
    setFileDecorations("vcs", new Map());
    setFileDecorations("label-test", new Map());
  });
});
