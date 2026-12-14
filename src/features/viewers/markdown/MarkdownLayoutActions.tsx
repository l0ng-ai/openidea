import { tx } from "@/platform/i18n";
import { isMdxPath } from "../fileKinds";
import { LayoutActions } from "../LayoutActions";
import { useMarkdownMode } from "./modes";

export function MarkdownLayoutActions({ path, tabId }: { path: string; tabId: string }) {
  const isMdx = isMdxPath(path);
  const mode = useMarkdownMode(tabId, path);
  return <LayoutActions tabId={tabId} mode={mode} label={tx("Markdown editor layout")} livePreview={!isMdx} />;
}
