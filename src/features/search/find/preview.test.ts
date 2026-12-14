import { describe, expect, it, vi } from "vitest";
import { _emitEditorEvent, type DocumentAttachment } from "@/editor/api";
import { releasePreview, takePreview } from "./preview";

const attachment = (path: string, doc: number) =>
  ({ path, doc, dirty: () => true, release: vi.fn() }) as unknown as DocumentAttachment;

describe("held search previews", () => {
  it("releases a held preview when its document is saved under another spelling of its path", () => {
    const held = attachment("/p/app/a.ts", 7);
    releasePreview(held);
    _emitEditorEvent({ type: "docSaved", doc: 7, path: "/p/lib/a.ts" });
    expect(held.release).toHaveBeenCalledOnce();
    expect(takePreview("/p/app/a.ts")).toBeUndefined();
  });
});
