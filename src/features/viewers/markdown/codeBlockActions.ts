/** `markdown.codeBlock` plugin actions, shared by Live Preview and Preview Only. */
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { executeAction } from "@/platform/actions";
import { evaluateWhen, getContext, useContextKeys } from "@/platform/context";
import {
  MARKDOWN_CODE_BLOCK_SLOT,
  markdownCodeBlockArg,
  markdownCodeBlockWhenContext,
  useMenuSlotItems,
  type MarkdownCodeBlockContext,
  type MenuSlotItem,
} from "@/workbench/contributions";
import type { ResolvedCodeBlockRange } from "./codeBlockRange";

type BlockWhen = Pick<MarkdownCodeBlockContext, "language" | "readOnly" | "viewMode">;

const NO_ITEMS: readonly MenuSlotItem[] = [];
const unsubscribed = () => () => {};

export const useCodeBlockSlotItems = (): readonly MenuSlotItem[] =>
  useMenuSlotItems((s) => s.slots[MARKDOWN_CODE_BLOCK_SLOT]) ?? NO_ITEMS;

/** One character per item: whether its `when` holds for the block. */
export function codeBlockItemMask(items: readonly MenuSlotItem[], block: BlockWhen): string {
  if (!items.length) return "";
  const context = Object.assign(Object.create(getContext()), markdownCodeBlockWhenContext(block));
  return items.map((item) => (evaluateWhen(item.when ?? undefined, context) ? "1" : "0")).join("");
}

/** The items for one block. Context changes re-render the block only when they change this list. */
export function useCodeBlockItems({ language, readOnly, viewMode }: BlockWhen): readonly MenuSlotItem[] {
  const items = useCodeBlockSlotItems();
  const mask = useSyncExternalStore(
    items.length ? useContextKeys.subscribe : unsubscribed,
    useCallback(
      () => codeBlockItemMask(items, { language, readOnly, viewMode }),
      [items, language, readOnly, viewMode],
    ),
  );
  return useMemo(() => (mask.includes("1") ? items.filter((_, i) => mask[i] === "1") : NO_ITEMS), [items, mask]);
}

export function runCodeBlockItem(
  item: MenuSlotItem,
  block: Pick<MarkdownCodeBlockContext, "path" | "language" | "info" | "text" | "readOnly" | "viewMode">,
  source: ResolvedCodeBlockRange | null,
) {
  const arg =
    item.arg ??
    markdownCodeBlockArg({
      ...block,
      info: source?.info ?? block.info,
      startLine: source?.startLine ?? null,
      endLine: source?.endLine ?? null,
      contentRange: source?.contentRange ?? null,
      linePrefix: source?.linePrefix ?? null,
    });
  void executeAction(item.action, arg);
}
