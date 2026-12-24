import { locationItems } from "@/editor/lsp/navigation";
import { openPopup } from "@/editor/lsp/popupStore";
import { tx } from "@/platform/i18n";

export async function showTargetFiles(targets: Parameters<typeof locationItems>[0]) {
  const items = await locationItems(targets);
  openPopup({ kind: "list", anchor: "center", targetKind: "targetFile", title: tx`Choose Target File`, items });
}
