export type RegExpCheck =
  | { kind: "match"; from: number; to: number }
  | { kind: "noMatch" }
  | { kind: "invalid"; message: string }
  /** Valid in newer engines, but not in the one that runs the check. */
  | { kind: "unsupported"; syntax: string };

type Compile = (source: string, flags: string) => RegExp;

/** Syntax an older web view may lack, each with an expression that compiles wherever it is supported. */
const NEWER_SYNTAX: readonly { used: RegExp; probe: string }[] = [
  { used: /\(\?<[=!]/, probe: "(?<" + "=a)b" },
  { used: /\(\?(?:[ims]+(?:-[ims]*)?|-[ims]+):/, probe: "(?i:a)" },
  { used: /\(\?<([^>=!]+)>.*\(\?<\1>/, probe: "(?<a>a)|(?<a>b)" },
];

function unsupportedSyntax(source: string, flags: string, compile: Compile): string | null {
  const compiles = (probe: string, probeFlags = "") => {
    try {
      compile(probe, probeFlags);
      return true;
    } catch {
      return false;
    }
  };
  for (const flag of flags) if ("dgimsuvy".includes(flag) && !compiles("", flag)) return flag;
  for (const { used, probe } of NEWER_SYNTAX) {
    const found = used.exec(source);
    if (found && !compiles(probe)) return found[0];
  }
  // The engine's Unicode version decides which properties it knows.
  const unicode = flags.includes("v") ? "v" : flags.includes("u") ? "u" : "";
  if (unicode)
    for (const [property] of source.matchAll(/\\[pP]\{[\w=]+\}/g)) if (!compiles(property, unicode)) return property;
  return null;
}

/** What `/source/flags` finds in `sample`, starting at its first character. */
export function checkRegExp(
  source: string,
  flags: string,
  sample: string,
  compile: Compile = (pattern, patternFlags) => new RegExp(pattern, patternFlags),
): RegExpCheck {
  let expression: RegExp;
  try {
    expression = compile(source, flags);
  } catch (e) {
    const syntax = unsupportedSyntax(source, flags, compile);
    if (syntax) return { kind: "unsupported", syntax };
    const message = e instanceof Error ? e.message : String(e);
    return {
      kind: "invalid",
      message: message.replace("Invalid regular expression: ", "").replace(`/${source}/${flags}: `, () => ""),
    };
  }
  const match = expression.exec(sample);
  return match ? { kind: "match", from: match.index, to: match.index + match[0].length } : { kind: "noMatch" };
}
