import { LanguageSupport, LRLanguage } from "@codemirror/language";
import { Parser, type Input, type TreeFragment } from "@lezer/common";
import type { LRParser } from "@lezer/lr";

/** `private(set)` with a modifier, type or variable after it, or the end of the text. */
const SET_VISIBILITY = /\b(public|protected|private)\(set\)(?=\s*(?:$|[\w$?\\(#/\u0080-\uffff]))/gi;
/** What makes the word after it a name: `$a->private(set)` is a call. */
const BEFORE_NAME = /(?:->|::)\s*$|[$\\\u0080-\uffff]$/;
/** How much is read around a chunk to recognize a `private(set)` at its edge. */
const MARGIN = 32;
/** A chunk of a string is all the text that is left; searching it for each chunk would take quadratic time. */
const MAX_CHUNK = 4096;

/** `input` with spaces for the `(set)` of PHP 8.4's `private(set)`, which the grammar does not know. */
class SetVisibilityInput implements Input {
  constructor(private readonly input: Input) {}

  get length() {
    return this.input.length;
  }

  get lineChunks() {
    return this.input.lineChunks;
  }

  chunk(from: number): string {
    const rest = this.input.chunk(from);
    const size = this.lineChunks ? rest.length : Math.min(rest.length, MAX_CHUNK);
    const text = rest.slice(0, size + MARGIN);
    // The second form is a chunk that starts inside `(set)`.
    if (!/\(set\)|^(?:s?e)?t?\)/i.test(text)) return rest.slice(0, size);
    const before = this.input.read(Math.max(0, from - MARGIN), from);
    const masked = (before + text).replace(SET_VISIBILITY, (match, visibility: string, at: number, all: string) =>
      BEFORE_NAME.test(all.slice(Math.max(0, at - MARGIN), at)) ? match : visibility.padEnd(match.length),
    );
    return masked.slice(before.length, before.length + size);
  }

  // The parser takes its tokens from the chunks.
  read(from: number, to: number): string {
    return this.input.read(from, to);
  }
}

/**
 * The PHP parser, reading `private(set) string $x` as `private string $x`: an error there would end the
 * class, and the members below it would be parsed as code outside it.
 */
class PhpParser extends Parser {
  constructor(private readonly php: LRParser) {
    super();
  }

  createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]) {
    return this.php.createParse(new SetVisibilityInput(input), fragments, ranges);
  }

  configure(options: Parameters<LRParser["configure"]>[0]): LRParser {
    return new PhpParser(this.php.configure(options)) as unknown as LRParser;
  }

  hasWrappers(): boolean {
    return this.php.hasWrappers();
  }
}

/** `base`, the stock PHP mode, that also reads PHP 8.4's `private(set)`. */
export function phpWithSetVisibility(base: LanguageSupport): LanguageSupport {
  const { data, parser, name } = base.language as LRLanguage;
  // The LRLanguage constructor is TS-private; `define` would mint a new `data`, which the mode's own is tied to.
  const language = new (LRLanguage as unknown as new (data: unknown, parser: Parser, name: string) => LRLanguage)(
    data,
    new PhpParser(parser),
    name,
  );
  return new LanguageSupport(language, base.support);
}
