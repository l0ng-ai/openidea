import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editorContributions } from "@/editor/api";
import { emitLocalIdeEvent } from "@/platform/ipc";

const forgetTemplates = vi.hoisted(() => vi.fn());
const forgetMacroCache = vi.hoisted(() => vi.fn());
vi.mock("./templates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./templates")>()),
  forgetTemplates,
}));
vi.mock("./macros", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./macros")>()),
  forgetMacroCache,
}));

import { activate } from "./editor";

const indexState = (indexing: boolean, files: number) =>
  emitLocalIdeEvent({ type: "indexState", indexing, files, symbols: 0 });

describe("Jinja templates and the index", () => {
  let dispose: () => void;
  beforeEach(() => {
    dispose = activate();
    forgetTemplates.mockReset();
    forgetMacroCache.mockReset();
  });
  afterEach(() => dispose());

  it("forgets the templates when indexing ends or the file count changes", () => {
    indexState(false, 10);
    expect(forgetTemplates).toHaveBeenCalledTimes(1);
    expect(forgetMacroCache).toHaveBeenCalledTimes(1);
    indexState(false, 11);
    expect(forgetTemplates).toHaveBeenCalledTimes(2);
    expect(forgetMacroCache).toHaveBeenCalledTimes(2);
    indexState(true, 11);
    indexState(false, 11);
    expect(forgetTemplates).toHaveBeenCalledTimes(3);
    expect(forgetMacroCache).toHaveBeenCalledTimes(3);
  });

  it("keeps them when an update leaves the file count as it was", () => {
    // A running app appending to an ignored log: the index reports idle after each write.
    indexState(false, 10);
    forgetTemplates.mockReset();
    forgetMacroCache.mockReset();
    for (let i = 0; i < 5; i++) indexState(false, 10);
    expect(forgetTemplates).not.toHaveBeenCalled();
    expect(forgetMacroCache).not.toHaveBeenCalled();
  });

  it("forgets cached macro templates when a template file changes on disk", () => {
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/app/templates/forms.html"], removed: [] });
    expect(forgetMacroCache).toHaveBeenCalledTimes(1);
    expect(forgetTemplates).not.toHaveBeenCalled();
    forgetMacroCache.mockReset();
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/app/app.py"], removed: [] });
    expect(forgetMacroCache).not.toHaveBeenCalled();
  });

  it("registers the unresolved template inspection", () => {
    expect(editorContributions().map((contribution) => contribution.id)).toContain("jinja.templateInspections");
  });
});
