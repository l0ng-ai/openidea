import { expect, it, vi } from "vitest";

it("leaves glyphs that need browser font metrics for the ordered renderer", async () => {
  const post = vi.spyOn(self, "postMessage").mockImplementation(() => {});
  const previous = self.onmessage;
  try {
    await import("./mathSvg.worker");
    self.onmessage!(
      new MessageEvent("message", {
        data: [
          { source: "x+1", display: false },
          { source: String.raw`x+\text{变量}`, display: false },
        ],
      }),
    );
    expect(post).toHaveBeenCalledWith([expect.stringContaining("<path"), null]);
  } finally {
    self.onmessage = previous;
    post.mockRestore();
  }
});
