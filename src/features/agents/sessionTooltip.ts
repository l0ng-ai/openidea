import type { ExternalSession } from "@/bindings";
import { formatMessage, type tx } from "@/platform/i18n";

export function sessionTooltip(
  session: Pick<ExternalSession, "title" | "cwd" | "createdMs" | "updatedMs">,
  translate: typeof tx,
): string {
  const lines = [session.title];
  if (session.cwd) lines.push(session.cwd);
  const localeTime = (ms: number) => new Date(ms).toLocaleString();
  if (session.createdMs != null) {
    lines.push(formatMessage(translate("Created: {time}"), { time: localeTime(session.createdMs) }));
  }
  if (session.updatedMs != null && session.updatedMs > 0) {
    lines.push(formatMessage(translate("Last updated: {time}"), { time: localeTime(session.updatedMs) }));
  }
  return lines.join("\n");
}
