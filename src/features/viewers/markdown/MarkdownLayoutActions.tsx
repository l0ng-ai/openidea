import { tx } from "@/platform/i18n";
import { isMdxPath } from "../fileKinds";
import { LayoutActions } from "../LayoutActions";
import { DRAFT_SCHEME, useMarkdownMode } from "./modes";

export function MarkdownLayoutActions({ path, tabId }: { path: string; tabId: string }) {
  const isMdx = !path.startsWith(DRAFT_SCHEME) && isMdxPath(path);
  const mode = useMarkdownMode(tabId, path);
  return <LayoutActions tabId={tabId} mode={mode} label={tx("Markdown editor layout")} livePreview={!isMdx} />;
}
