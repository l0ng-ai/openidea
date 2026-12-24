import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearTextEditorWrapperOverrides,
  defaultTextEditorWrapperFor,
  firstMatchedFileEditorCandidate,
  moveTextEditorWrapperOverrides,
  pruneClosedOptionWrapperOverrides,
  registerFileEditorProvider,
  registerTextEditorWrapper,
  resolveFileEditor,
  setTextEditorWrapperOverride,
  textEditorWrapperFor,
  useTextEditorWrappers,
} from "./contributions";

describe("file editor providers", () => {
  it("asks providers in order; failures fall through; disposal removes them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const disposers = [
      registerFileEditorProvider({
        id: "late",
        order: 50,
        resolve: (p) => ({ kind: "late", key: `late:${p}`, path: p }),
      }),
      registerFileEditorProvider({
        id: "broken",
        order: 5,
        resolve: () => Promise.reject(new Error("no backend")),
      }),
      registerFileEditorProvider({
        id: "png",
        order: 10,
        resolve: (p) => (p.endsWith(".png") ? { kind: "image", key: p, path: p } : null),
      }),
    ];
    expect((await resolveFileEditor("/a.png"))?.input.kind).toBe("image");
    expect((await resolveFileEditor("/a.txt"))?.input.kind).toBe("late");
    disposers.forEach((d) => d());
    expect(await resolveFileEditor("/a.png")).toBeNull();
  });

  it("releases a failed provider's acquisition before trying the next provider", async () => {
    const live = new Set(["failed", "winner"]);
    const disposers = [
      registerFileEditorProvider({
        id: "acquired-failure",
        order: 1,
        resolve: (_path, context) => {
          context.onAdmission(
            () => {},
            async () => {
              live.delete("failed");
            },
          );
          throw new Error("probe failed after acquisition");
        },
      }),
      registerFileEditorProvider({
        id: "acquired-winner",
        order: 2,
        resolve: (_path, context) => {
          context.onAdmission(
            () => {},
            async () => {
              live.delete("winner");
            },
          );
          return { kind: "viewer", key: "winner" };
        },
      }),
    ];
    try {
      const resolution = (await resolveFileEditor("/a"))!;
      expect(live).toEqual(new Set(["winner"]));
      await resolution.rollback();
      expect(live).toEqual(new Set());
    } finally {
      disposers.forEach((dispose) => dispose());
    }
  });

  afterEach(() => {
    clearTextEditorWrapperOverrides();
  });

  it("finds the text editor wrapper of a path", () => {
    const dispose = registerTextEditorWrapper({ id: "md", matches: (p) => p.endsWith(".md"), component: () => null });
    const wrappers = useTextEditorWrappers.getState().wrappers;
    expect(textEditorWrapperFor(wrappers, "/r/README.md")?.id).toBe("md");
    expect(textEditorWrapperFor(wrappers, "/r/a.ts")).toBeUndefined();
    dispose();
    expect(useTextEditorWrappers.getState().wrappers.size).toBe(0);
  });

  it("prefers non-fallback wrappers, skips optionOnly by default, and honors per-file overrides", () => {
    const offBuiltin = registerTextEditorWrapper({
      id: "builtin.html",
      fallback: true,
      matches: (p) => p.endsWith(".html"),
      component: () => null,
    });
    const offPlugin = registerTextEditorWrapper({
      id: "plugin.inspector",
      matches: (p) => p.endsWith(".html"),
      component: () => null,
    });
    const offOption = registerTextEditorWrapper({
      id: "plugin.option",
      optionOnly: true,
      matches: (p) => p.endsWith(".html"),
      component: () => null,
    });
    try {
      const wrappers = () => useTextEditorWrappers.getState().wrappers;
      // Non-fallback plugin beats fallback built-in; optionOnly is skipped by default.
      expect(defaultTextEditorWrapperFor(wrappers(), "/p/index.html")?.id).toBe("plugin.inspector");
      expect(textEditorWrapperFor(wrappers(), "/p/index.html")?.id).toBe("plugin.inspector");

      // Explicit per-file override switches back to built-in or activates an optionOnly wrapper.
      setTextEditorWrapperOverride("/p/index.html", "builtin.html");
      expect(textEditorWrapperFor(wrappers(), "/p/index.html")?.id).toBe("builtin.html");
      expect(defaultTextEditorWrapperFor(wrappers(), "/p/index.html")?.id).toBe("plugin.inspector");

      setTextEditorWrapperOverride("/p/index.html", "plugin.option");
      expect(textEditorWrapperFor(wrappers(), "/p/index.html")?.id).toBe("plugin.option");

      // Moving a file carries its override; disposing the overridden wrapper falls back cleanly.
      moveTextEditorWrapperOverrides((p) => (p === "/p/index.html" ? "/p/moved.html" : null));
      expect(textEditorWrapperFor(wrappers(), "/p/moved.html")?.id).toBe("plugin.option");
      offOption();
      expect(textEditorWrapperFor(wrappers(), "/p/moved.html")?.id).toBe("plugin.inspector");

      // Clearing overrides returns to default resolution.
      setTextEditorWrapperOverride("/p/moved.html", "builtin.html");
      expect(textEditorWrapperFor(wrappers(), "/p/moved.html")?.id).toBe("builtin.html");
      clearTextEditorWrapperOverrides();
      expect(textEditorWrapperFor(wrappers(), "/p/moved.html")?.id).toBe("plugin.inspector");

      // Pruning closed tabs clears optionOnly and unregistered overrides for those paths while keeping fallback and in-flight overrides.
      const offOptionAgain = registerTextEditorWrapper({
        id: "plugin.option",
        optionOnly: true,
        matches: (p) => p.endsWith(".html"),
        component: () => null,
      });
      try {
        setTextEditorWrapperOverride("/p/a.html", "plugin.option");
        setTextEditorWrapperOverride("/p/b.html", "builtin.html");
        setTextEditorWrapperOverride("/p/inflight.html", "plugin.option");
        setTextEditorWrapperOverride("/p/gone.html", "plugin.removed");
        pruneClosedOptionWrapperOverrides(new Set(["/p/a.html", "/p/b.html", "/p/gone.html"]));
        expect(textEditorWrapperFor(wrappers(), "/p/a.html")?.id).toBe("plugin.inspector");
        expect(textEditorWrapperFor(wrappers(), "/p/b.html")?.id).toBe("builtin.html");
        expect(textEditorWrapperFor(wrappers(), "/p/inflight.html")?.id).toBe("plugin.option");
        expect(useTextEditorWrappers.getState().overrides["/p/gone.html"]).toBeUndefined();
      } finally {
        offOptionAgain();
      }
    } finally {
      offOption();
      offPlugin();
      offBuiltin();
    }
  });

  it("excludes catch-all content probers from firstMatchedFileEditorCandidate", () => {
    const offProber = registerFileEditorProvider({
      id: "prober.hex",
      order: 40,
      resolve: () => null,
    });
    const offMatched = registerFileEditorProvider({
      id: "viewer.notebook",
      order: 50,
      matches: (p) => p.endsWith(".ipynb"),
      resolve: (p) => ({ kind: "notebook", key: p, path: p }),
    });
    try {
      expect(firstMatchedFileEditorCandidate("/p/index.html")).toBeUndefined();
      expect(firstMatchedFileEditorCandidate("/p/demo.ipynb")).toBe("viewer.notebook");
    } finally {
      offMatched();
      offProber();
    }
  });
});
