/** DOMPurify's default link schemes plus `file:` and jdtls' `jdt:` (library classes). */
export const ALLOWED_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|file|jdt):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

function isAttrWhitespace(code: number): boolean {
  return (
    code <= 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    code === 0x180e ||
    (code >= 0x2000 && code <= 0x2029) ||
    code === 0x205f ||
    code === 0x3000
  );
}

export function isAllowedUri(value: string): boolean {
  let compact = "";
  for (const ch of value) if (!isAttrWhitespace(ch.charCodeAt(0))) compact += ch;
  return ALLOWED_URI.test(compact);
}
