/**
 * Character class content: CJK and full-width punctuation, and curly quotes. Chinese and Japanese text
 * runs on after a URL without a space (`http://localhost:5173，按 q 退出`), so a URL written in text
 * ends there. Letters are left out: a path may hold them (`http://localhost/文档/a.html`).
 */
export const CJK_PUNCTUATION =
  "\\u2018-\\u201f\\u3000-\\u3003\\u3008-\\u301f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65";

/**
 * A `file://` URL (compiler output such as Kotlin's `file:///src/A.kt:15:56`) as a file location:
 * it opens in the editor, on the machine the output comes from, like a plain path.
 */
export function fileUrlTarget(url: string): { path: string; line?: number; col?: number } | null {
  const m = /^file:\/\/[^/]*(\/.*?)(?::(\d+)(?::(\d+))?)?$/i.exec(url);
  if (!m) return null;
  let path: string;
  try {
    path = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  // `file:///C:/x` is the Windows path `C:/x`.
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  return { path, line: m[2] ? Number(m[2]) : undefined, col: m[3] ? Number(m[3]) : undefined };
}
