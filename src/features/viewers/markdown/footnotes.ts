import { Lexer, type Marked, type MarkedExtension, type Token, type Tokens } from "marked";

interface Footnote extends Tokens.Generic {
  number: number;
  references: number;
  tokens: Token[];
}

interface Reference extends Tokens.Generic {
  note: Footnote;
  number: number;
}

const DEFINITION = /^ {0,3}\[\^([^\]\s]+)\]:[ \t]*(.*)(?:\n|$)/;
const CONTINUATION = /^(?:[ \t]*\n)*(?: {4}|\t)(.*)(?:\n|$)/;
const REFERENCE = /^\[\^([^\]\s]+)\]/;
/** A line that underlines a heading or the header of a table. */
const UNDERLINE = String.raw` {0,3}[-=:|][-=:| \t]*(?:\n|$)`;
/** The start of a line that is blank or is, or may be, more than the text of a paragraph. */
const BLOCK_START = [
  String.raw`[ \t]*(?:\n|$)`,
  String.raw` {4}| {0,3}\t`,
  UNDERLINE,
  String.raw` {0,3}(?:#{1,6}|[-+*]|\d{1,9}[.)])(?:\s|$)`,
  String.raw` {0,3}(?:[>|]|\`{3}|~{3}|\$\$|\\\[|\[\^[^\]\s]+\]:)`,
  // HTML, but not `<https://…>`.
  String.raw` {0,3}<(?![A-Za-z][\w+.-]*:)`,
  String.raw` {0,3}([*_])[ \t]*(?:\1[ \t]*){2,}(?:\n|$)`,
].join("|");
/** Lines that continue the paragraph above them without an indent. */
const LAZY_LINES = new RegExp(String.raw`^(?:(?!${BLOCK_START}).*(?:\n|$)(?!${UNDERLINE}))+`);

/** Whether `tokens` end in a paragraph that the next line can continue. */
function endsInParagraph(tokens: readonly Token[]): boolean {
  const last = tokens.at(-1);
  if (last?.type === "list") return endsInParagraph((last as Tokens.List).items.at(-1)!.tokens);
  if (last?.type === "blockquote") return endsInParagraph((last as Tokens.Blockquote).tokens);
  return last?.type === "paragraph" || last?.type === "text";
}

export function footnoteExtension(anchorPrefix: string, blockStarts = true): MarkedExtension {
  const documents = new WeakMap<Lexer, { notes: Map<string, Footnote>; count: number }>();
  const noteId = (note: Footnote) => `${anchorPrefix}footnote:${note.number}`;
  const refId = (note: Footnote, index: number) => `${noteId(note)}:${index}`;
  return {
    extensions: [
      {
        name: "footnoteDefinition",
        level: "block",
        start(src) {
          if (!blockStarts) return undefined;
          return /^ {0,3}\[\^[^\]\s]+\]:/m.exec(src)?.index;
        },
        tokenizer(src): Footnote | Tokens.Space | undefined {
          const first = DEFINITION.exec(src);
          if (!first) return;
          let end = first[0].length;
          let text = first[2]! + "\n";
          /** Where the last unindented lines start in `text`: a paragraph, whatever is before it. */
          let paragraph = 0;
          for (;;) {
            const rest = src.slice(end);
            const indented = CONTINUATION.exec(rest)?.[0];
            if (indented) {
              end += indented.length;
              text += indented.replace(/^(?<blank>(?:[ \t]*\n)*)(?: {4}|\t)/, "$<blank>");
              continue;
            }
            const lazy = LAZY_LINES.exec(rest)?.[0];
            // A lexer and tokenizer of their own: the document's would keep the inline content of what is thrown away.
            const lexer = lazy && new Lexer({ ...this.lexer.options, tokenizer: null });
            if (!lexer || !endsInParagraph(lexer.blockTokens(text.slice(paragraph)))) break;
            end += lazy.length;
            paragraph = text.length;
            text += lazy;
          }
          const raw = src.slice(0, end);
          let doc = documents.get(this.lexer);
          if (!doc) {
            doc = { notes: new Map(), count: 0 };
            documents.set(this.lexer, doc);
          }
          const label = first[1]!.toLowerCase();
          if (doc.notes.has(label)) return { type: "space", raw };
          const note: Footnote = {
            type: "footnoteDefinition",
            raw,
            number: 0,
            references: 0,
            tokens: this.lexer.blockTokens(text),
          };
          doc.notes.set(label, note);
          return note;
        },
        renderer() {
          return "";
        },
      },
      {
        name: "footnoteSection",
        renderer(token) {
          const notes = token.notes as Footnote[];
          const items = notes.map((note) => {
            const links = Array.from(
              { length: note.references },
              (_, i) => `<a href="#${refId(note, i + 1)}" role="doc-backlink">↩${i ? `<sup>${i + 1}</sup>` : ""}</a>`,
            ).join(" ");
            const content = this.parser.parse(note.tokens).trimEnd();
            const withBacklinks = content.endsWith("</p>")
              ? content.replace(/<\/p>$/, ` ${links}</p>`)
              : `${content}<div>${links}</div>`;
            return `<aside id="${noteId(note)}" role="doc-footnote"><sup>${note.number}</sup><div>${withBacklinks}</div></aside>\n`;
          });
          return `<section role="doc-endnotes"><hr>${items.join("")}</section>\n`;
        },
      },
      {
        name: "footnoteReference",
        level: "inline",
        start(src) {
          return /\[\^[^\]\s]+\]/.exec(src)?.index;
        },
        tokenizer(src): Reference | undefined {
          const match = REFERENCE.exec(src);
          const doc = documents.get(this.lexer);
          if (!match || !doc || this.lexer.state.inLink) return;
          const note = doc.notes.get(match[1]!.toLowerCase());
          if (!note) return;
          if (!note.number) note.number = ++doc.count;
          return { type: "footnoteReference", raw: match[0], note, number: ++note.references };
        },
        renderer(token) {
          const { note, number } = token as Reference;
          return `<sup><a id="${refId(note, number)}" href="#${noteId(note)}" role="doc-noteref">[${note.number}]</a></sup>`;
        },
      },
    ],
  };
}

export function renderFootnotes(marked: Marked, tokens: Token[]): string {
  const notes: Footnote[] = [];
  marked.walkTokens(tokens, (token) => {
    if (token.type !== "footnoteDefinition") return;
    const note = token as Footnote;
    if (note.number) notes.push(note);
  });
  if (!notes.length) return "";
  notes.sort((a, b) => a.number - b.number);
  return marked.parser([{ type: "footnoteSection", raw: "", notes }]);
}
