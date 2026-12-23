/**
 * Character class content: CJK and full-width punctuation, and curly quotes. Chinese and Japanese text
 * runs on after a URL without a space (`http://localhost:5173，按 q 退出`), so a URL written in text
 * ends there. Letters are left out: a path may hold them (`http://localhost/文档/a.html`).
 */
export const CJK_PUNCTUATION =
  "\\u2018-\\u201f\\u3000-\\u3003\\u3008-\\u301f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65";
