import { onTestFinished, vi } from "vitest";

/** Model a browser copy with separate plain and rich clipboard representations. */
export function mockGridClipboard() {
  let html = "";
  const writeText = vi.fn((_text: string) => {});
  class Item {
    readonly data: Record<string, string>;
    constructor(data: Record<string, string>) {
      this.data = data;
    }
  }
  vi.stubGlobal("ClipboardItem", Item);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const write = async ([item]: Item[]) => {
    html = item!.data["text/html"]!;
    writeText(item!.data["text/plain"]!);
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write, writeText } });
  const clipboardData = {
    getData: (type: string) => (type === "text/html" ? html : writeText.mock.lastCall![0].replace(/\r\n/g, "\n")),
  };
  return { writeText, clipboardData };
}
