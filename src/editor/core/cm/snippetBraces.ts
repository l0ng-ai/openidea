// CodeMirror cannot parse braces in a field's default text: noncharacters stand in for them until insertion.
const OPEN = "\uFDD0";
const CLOSE = "\uFDD1";

/** Text for a `${1:…}` default that may contain braces; only `applySnippet` turns them back. */
export const escapeFieldBraces = (text: string) => text.replaceAll("{", OPEN).replaceAll("}", CLOSE);

/** The same for `\{` and `\}`: CodeMirror misplaces a field that has several of them before it on its line. */
export const escapedToFieldBraces = (snippet: string) => snippet.replace(/\\([{}])/g, (_, b) => escapeFieldBraces(b));

export const restoreFieldBraces = (text: string) => text.replaceAll(OPEN, "{").replaceAll(CLOSE, "}");
