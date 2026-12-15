import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { provideEditorService } from "@/workbench/contributions";
import { CombinedDiffTab, CombinedDiffView } from "../CombinedDiff";
import { combinedDiffInput, diffInput, type DiffData } from "../diffInput";

const items: DiffData[] = ["/r/a.txt", "/r/b.txt"].map((path) => ({
  path,
  left: { type: "text", text: "before", label: "Before" },
  right: { type: "text", text: "after", label: "After" },
}));
const closeInput = vi.fn();
provideEditorService({ closeInput } as never);

async function escapeInSecondBlock() {
  const block = screen.getByRole("region", { name: "b.txt" });
  const pane = (await within(block).findByText("after")).closest<HTMLElement>(".cm-content")!;
  pane.focus();
  return fireEvent.keyDown(pane, { key: "Escape", code: "Escape", keyCode: 27 });
}

it("closes the combined tab, not the individual file, on Esc in a block", async () => {
  const input = combinedDiffInput({ items });
  render(<CombinedDiffTab input={input} />);
  await escapeInSecondBlock();
  expect(closeInput).toHaveBeenCalledExactlyOnceWith(input.key);
});

it("leaves Esc alone in a combined view embedded in another tab", async () => {
  const entries = items.map((data) => ({ key: diffInput(data).key, data }));
  render(<CombinedDiffView items={entries} tabKey="changes" />);
  expect(await escapeInSecondBlock()).toBe(true);
});
