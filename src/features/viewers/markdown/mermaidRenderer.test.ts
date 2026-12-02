import { afterEach, expect, it, vi } from "vitest";
import { drawMermaidInPreview } from "./mermaidRenderer";
import { previewRequest } from "./isolatedPreview";

vi.mock("./isolatedPreview", () => ({ previewRequest: vi.fn() }));

afterEach(() => {
  globalThis.openideaMarkdownPreviewId = undefined;
  globalThis.openideaMermaidDrawing = undefined;
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("retries in the isolated renderer after a timeout and ignores the first request's late failure", async () => {
  vi.useFakeTimers();
  globalThis.openideaMarkdownPreviewId = "preview";
  let rejectFirst!: (error: Error) => void;
  vi.mocked(previewRequest)
    .mockReturnValueOnce(new Promise((_resolve, reject) => (rejectFirst = reject)))
    .mockResolvedValueOnce(undefined);

  const first = drawMermaidInPreview("graph TD; A --> B", {});
  await vi.advanceTimersByTimeAsync(6000);
  expect(await first).toBeNull();

  const second = drawMermaidInPreview("graph TD; C --> D", {});
  const command = vi.mocked(previewRequest).mock.calls[1]![1];
  expect(command.type).toBe("draw");
  if (command.type !== "draw") throw new Error("Expected a drawing request");
  const { request } = JSON.parse(command.payload) as { request: number };
  rejectFirst(new Error("renderer closed"));
  await Promise.resolve();
  const drawing = { svg: "<svg />" };
  globalThis.openideaMermaidDrawing!({ request, drawing });
  expect(await second).toEqual(drawing);
});
