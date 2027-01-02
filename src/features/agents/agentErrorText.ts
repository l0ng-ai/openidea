import { useTxTemplate } from "@/platform/i18n";

/** Translates an error of the agent settings pages; what a server or a parser printed below its first line stays as written. */
export function useAgentErrorText(): (error: string) => string {
  const translate = useTxTemplate();
  return (error) => error.replace(/^.+?(?=:?(?:\n|$))/, (line) => translate(line));
}
