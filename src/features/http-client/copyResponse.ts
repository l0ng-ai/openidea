/** Copy Response Body: the response text as the viewer shows it, from the toolbar or the body menu. */
import type { Action } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { notifications, showStatusInfo } from "@/workbench/contributions";

export const COPY_RESPONSE_BODY = "http.copyResponseBody";

/** What the response pane shows, and whether the server sent more than this. */
export interface CopyResponseBodyArg {
  text: string;
  truncated: boolean;
}

function copyTarget(arg: unknown): CopyResponseBodyArg | null {
  if (!arg || typeof arg !== "object") return null;
  const { text, truncated } = arg as { text?: unknown; truncated?: unknown };
  return typeof text === "string" && text !== "" ? { text, truncated: truncated === true } : null;
}

export async function copyResponseBody(arg: unknown): Promise<void> {
  const target = copyTarget(arg);
  if (!target) return;
  try {
    await writeClipboardText(target.text);
  } catch (error) {
    notifications().notify({
      level: "error",
      title: tx("Cannot access the clipboard"),
      body: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (target.truncated) showStatusInfo(tx("Copied the response body (truncated)"));
  else showStatusInfo(tx("Copied the response body"));
}

export const copyResponseBodyAction: Action = {
  id: COPY_RESPONSE_BODY,
  title: "Copy Response Body",
  category: "Tools",
  icon: "copy",
  keywords: ["http client", "response", "copy", "clipboard"],
  hidden: true,
  enabled: ({ arg }) => copyTarget(arg) !== null,
  run: ({ arg }) => copyResponseBody(arg),
};
