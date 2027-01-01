import { commands, nextRequestId, type DocId, type Markup } from "@/platform/ipc";
import { lspRequest } from "./lsp";

/** One mounted mouse-hover's deferred contributions. */
export function appendHoverDocumentation(
  doc: DocId,
  source: [revision: number, markup: Markup],
  isCurrent: () => boolean,
  append: (markdown: string[]) => void,
): () => void {
  const id = nextRequestId();
  let closed = false;
  let pending = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (pending) void commands.cancelRequest(id).catch(() => {});
  };
  const wanted = () => !closed && isCurrent();
  const timer = setTimeout(close, 8_000);
  void lspRequest(() => {
    pending = true;
    return commands.lspHoverAppend(id, doc, source[0], source[1]);
  }, wanted)
    .then((items) => {
      if (wanted() && items.length) append(items);
    })
    .catch(() => {})
    .finally(() => {
      pending = false;
      clearTimeout(timer);
    });
  return close;
}
