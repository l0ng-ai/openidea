import { clearLineTokens } from "@/editor/lineTokens";

export function clearPreviewCache() {
  clearLineTokens();
}

export { releasePreview, takePreview } from "@/editor/previewDocuments";
