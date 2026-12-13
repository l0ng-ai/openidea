import { tx } from "@/platform/i18n";
import { isMdxPath } from "../fileKinds";
import { LayoutActions } from "../LayoutActions";
import { effectiveMarkdownMode, modeOf, useMarkdownModes } from "./modes";

export function MarkdownLayoutActions({ path, tabId }: { path: string; tabId: string }) {
  const isMdx = isMdxPath(path);
  const mode = useMarkdownModes((s) => effectiveMarkdownMode(modeOf(s, tabId), path));
  return <LayoutActions tabId={tabId} mode={mode} label={tx("Markdown editor layout")} livePreview={!isMdx} />;
}
