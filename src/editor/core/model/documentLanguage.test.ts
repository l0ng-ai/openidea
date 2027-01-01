import { expect, it, vi } from "vitest";
import { language as languageFacet } from "@codemirror/language";
import { useProject } from "@/platform/project";
import { createMemoryBackend } from "../backend";
import { DocumentManager } from "./document";
import { EditorSlot } from "./slot";

const loading = vi.hoisted(() => {
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { ready, finish, started: false, modes: [] as string[] };
});

vi.mock("../cm/languages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cm/languages")>();
  return {
    ...actual,
    loadSupport: async (...args: Parameters<typeof actual.loadSupport>) => {
      loading.started = true;
      loading.modes.push(args[0].name);
      await loading.ready;
      return actual.loadSupport(...args);
    },
  };
});

it("waits for the lazy mode before exposing an Angular document to its first slot", async () => {
  const manager = new DocumentManager(
    createMemoryBackend({ "/p/angular.json": "{}", "/p/src/app.html": "<p>{{ name }}</p>" }),
    { settings: () => ({}), notify: vi.fn() },
  );
  let acquired = false;
  const pending = manager.acquire("/p/src/app.html").then((model) => {
    acquired = true;
    return model;
  });
  await vi.waitFor(() => expect(loading.started).toBe(true));
  try {
    expect(acquired).toBe(false);
  } finally {
    loading.finish();
  }
  const model = await pending;
  const slot = new EditorSlot(model, "t1", {
    onFocus() {},
    onBlur() {},
    onSelection() {},
    onUserEdit() {},
    onContextMenu() {},
  });
  expect(slot.currentState().facet(languageFacet)?.name).toBe("angular");
  expect(loading.modes).toEqual(expect.arrayContaining(["HTML", "Angular Template"]));
  slot.dispose();
  manager.stop();
});

it("shows an open document with a custom file type as the type is edited", async () => {
  loading.finish();
  const previous = useProject.getState();
  const apply = (keywords: string[], lineComment: string) =>
    useProject.setState({
      settings: {
        files: { customFileTypes: { "custom-acme": { name: "Acme", lineComment, keywords: [keywords] } } },
      } as never,
    });
  const manager = new DocumentManager(createMemoryBackend({ "/p/a.acme": "rule when" }), {
    settings: () => ({}),
    notify: vi.fn(),
  });
  manager.start();
  try {
    const model = await manager.acquire("/p/a.acme");
    const slot = new EditorSlot(model, "t1", {
      onFocus() {},
      onBlur() {},
      onSelection() {},
      onUserEdit() {},
      onContextMenu() {},
    });
    const mode = () => slot.currentState().facet(languageFacet);
    const comment = () => slot.currentState().languageDataAt<{ line?: string }>("commentTokens", 0)[0]?.line;
    // The backend's event may come before the settings do.
    model.setLanguage("custom-acme");
    expect(mode()?.name).not.toBe("custom");
    apply(["rule"], ";");
    await vi.waitFor(() => expect(mode()?.name).toBe("custom"));
    expect(comment()).toBe(";");
    const first = mode();
    apply(["rule", "when"], "%");
    await vi.waitFor(() => expect(mode()).not.toBe(first));
    expect(mode()?.name).toBe("custom");
    expect(comment()).toBe("%");
    slot.dispose();
  } finally {
    manager.stop();
    useProject.setState(previous, true);
  }
});
