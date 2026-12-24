// CodeMirror cannot parse braces in a field's default text: noncharacters stand in for them until insertion.
const OPEN = "\uFDD0";
const CLOSE = "\uFDD1";

/** Text for a `${1:…}` default that may contain braces; only `applySnippet` turns them back. */
export const escapeFieldBraces = (text: string) => text.replaceAll("{", OPEN).replaceAll("}", CLOSE);

export const restoreFieldBraces = (text: string) => text.replaceAll(OPEN, "{").replaceAll(CLOSE, "}");
