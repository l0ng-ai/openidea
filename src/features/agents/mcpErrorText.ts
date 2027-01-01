import { useTxTemplate } from "@/platform/i18n";

/** Translates an error of the MCP page; what a server printed stays as written below its first line. */
export function useMcpErrorText(): (error: string) => string {
  const translate = useTxTemplate();
  return (error) => error.replace(/^.+?(?=:?(?:\n|$))/, (line) => translate(line));
}
