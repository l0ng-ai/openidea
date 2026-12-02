/** Text scanning shared by the C / C++ editor features. */

/**
 * `text` with comments, string and character literals replaced by spaces (same offsets), and
 * preprocessor lines blanked, so braces and semicolons can be counted.
 */
export function maskCode(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let i = 0;
  let lineStart = true;
  while (i < text.length) {
    const c = text[i]!;
    if (lineStart && c === "#") {
      let j = i;
      while (j < text.length && !(text[j] === "\n" && text[j - 1] !== "\\")) j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === "\n") lineStart = true;
    else if (c !== " " && c !== "\t") lineStart = false;
    if (c === "/" && text[i + 1] === "/") {
      const j = text.indexOf("\n", i);
      const end = j < 0 ? text.length : j;
      blank(i, end);
      i = end;
    } else if (c === "/" && text[i + 1] === "*") {
      const j = text.indexOf("*/", i + 2);
      const end = j < 0 ? text.length : j + 2;
      blank(i, end);
      i = end;
    } else if (c === "R" && text[i + 1] === '"' && !/\w/.test(text[i - 1] ?? "")) {
      const delim = /^R"([^(\s]*)\(/.exec(text.slice(i));
      const close = delim ? text.indexOf(`)${delim[1]}"`, i) : -1;
      const end = close < 0 ? text.length : close + delim![1]!.length + 2;
      blank(i + 1, end);
      i = end;
    } else if (c === '"' || (c === "'" && !/[0-9A-Fa-f]/.test(text[i - 1] ?? ""))) {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      blank(i + 1, Math.min(j, text.length));
      i = j + 1;
    } else i++;
  }
  return out.join("");
}
