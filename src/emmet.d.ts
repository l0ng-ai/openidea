// `emmet` ships typings its package.json "exports" does not expose; the subset used here.
declare module "emmet" {
  export type SyntaxType = "markup" | "stylesheet";
  export interface UserConfig {
    type?: SyntaxType;
    syntax?: string;
    options?: Record<string, unknown>;
    /** Text to wrap with the abbreviation; the items go to a `*` without a count. */
    text?: string[];
  }
  export interface Config extends UserConfig {
    options: Record<string, unknown>;
    snippets: Record<string, string>;
  }
  export interface StylesheetAbbreviationNode {
    name?: string;
  }
  export interface ExtractedAbbreviation {
    abbreviation: string;
    location: number;
    start: number;
    end: number;
  }
  export default function expandAbbreviation(abbr: string, config?: UserConfig): string;
  export function resolveConfig(config?: UserConfig): Config;
  export function parseStylesheet(abbr: string, config: Config): StylesheetAbbreviationNode[];
  export function stringifyStylesheet(abbr: StylesheetAbbreviationNode[], config: Config): string;
  export function extract(
    line: string,
    pos?: number,
    options?: Partial<{ lookAhead: boolean; type: SyntaxType; prefix: string }>,
  ): ExtractedAbbreviation | undefined;
}
