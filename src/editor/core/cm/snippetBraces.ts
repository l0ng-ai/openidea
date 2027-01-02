// CodeMirror cannot parse braces in a field's default text, and indents every line of a snippet:
// noncharacters stand in for them until insertion.
const OPEN = "\uFDD0";
const CLOSE = "\uFDD1";
/** A line break in a snippet after which the text stays as it is, without the snippet's indentation. */
export const VERBATIM_BREAK = "\uFDD2";

/** Text for a `${1:…}` default that may contain braces; only `applySnippet` turns them back. */
export const escapeFieldBraces = (text: string) => text.replaceAll("{", OPEN).replaceAll("}", CLOSE);

/**
 * `text` as plain text of a snippet. CodeMirror misplaces a field after several `\{` on its line, which
 * goes on past a `VERBATIM_BREAK`, so there the braces are placeholders.
 */
export const escapeSnippetText = (text: string) =>
  text.includes(VERBATIM_BREAK) ? escapeFieldBraces(text) : text.replace(/[{}]/g, "\\$&");

/** `text` as it is inserted. The length stays, so positions in it hold. */
export const restorePlaceholders = (text: string) =>
  text.replaceAll(OPEN, "{").replaceAll(CLOSE, "}").replaceAll(VERBATIM_BREAK, "\n");

/** The same for `\{` and `\}`: CodeMirror misplaces a field that has several of them before it on its line. */
export const escapedToFieldBraces = (snippet: string) => snippet.replace(/\\([{}])/g, (_, b) => escapeFieldBraces(b));
