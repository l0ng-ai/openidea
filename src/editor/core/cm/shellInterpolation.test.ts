import { describe, expect, it } from "vitest";
import { StreamLanguage } from "@codemirror/language";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { highlightTree, tags } from "@lezer/highlight";
import { shellInterpolation } from "./shellInterpolation";
import { openideaHighlightStyle } from "./highlight";

const language = StreamLanguage.define(shellInterpolation(shell));
function tokens(doc: string) {
  const result: { text: string; cls: string }[] = [];
  highlightTree(language.parser.parse(doc), openideaHighlightStyle, (from, to, cls) => {
    result.push({ text: doc.slice(from, to), cls });
  });
  return result;
}
const token = (text: string, tag: typeof tags.string) => ({ text, cls: openideaHighlightStyle.style([tag]) });

describe("shell interpolation", () => {
  it("separates variables, command substitutions and arithmetic inside strings", () => {
    const result = tokens('echo "$name ${count:-1} $(echo hi) $((count + 1))"');
    for (const text of ["$", "${", "}", "$(", ")", "$((", "))"]) {
      expect(result).toContainEqual(token(text, tags.special(tags.brace)));
    }
    for (const text of ["name", "count"]) expect(result).toContainEqual(token(text, tags.variableName));
    expect(result).toContainEqual(token("1", tags.number));
    expect(result).toContainEqual(token("+", tags.operator));
    expect(result).toContainEqual(token("echo", tags.standard(tags.variableName)));
  });

  it("highlights parameter operators without treating length expansion as a comment", () => {
    const result = tokens('echo "${#name} ${name:-1}"');
    expect(result).toContainEqual(token("#", tags.operator));
    expect(result).toContainEqual(token("name", tags.variableName));
    expect(result).toContainEqual(token(":-", tags.operator));
    expect(result.some((item) => item.cls === openideaHighlightStyle.style([tags.comment]))).toBe(false);
  });

  it("keeps nested command substitutions and quoted strings independent", () => {
    const result = tokens('echo "$(echo "$(echo hi)") after"');
    expect(result.filter((item) => item.text === "$(")).toHaveLength(2);
    expect(result.filter((item) => item.text === ")")).toHaveLength(2);
    expect(result).toContainEqual(token(' after"', tags.string));
  });

  it("ends a <<- heredoc at a tab-indented delimiter", () => {
    const result = tokens("\tcat <<- 'EOF'\n\t\tDROP DATABASE x;\n\tEOF\n\tcat $dir/database.sql");
    expect(result).toContainEqual(token("\t\tDROP DATABASE x;", tags.special(tags.string)));
    expect(result).toContainEqual(token("\tEOF", tags.special(tags.string)));
    expect(result.filter((item) => item.text === "cat")).toHaveLength(2);
    expect(result).toContainEqual(token("dir", tags.variableName));
  });

  it("keeps the heredoc line and arithmetic shifts as code", () => {
    const result = tokens("cat <<EOF | grep x\nEOF\necho $((1 << 2))\necho done");
    expect(result).toContainEqual(token("grep", tags.standard(tags.variableName)));
    expect(result).toContainEqual(token("<<", tags.operator));
    expect(result.filter((item) => item.text === "echo")).toHaveLength(2);
  });

  /** Whether the line after `script` is read as code. */
  const codeAfter = (script: string) =>
    tokens(`${script}\ncurl`).some(
      (item) => item.text === "curl" && item.cls === token("", tags.standard(tags.variableName)).cls,
    );

  it("reads << in a (( … )) command as a shift", () => {
    const result = tokens("(( flags |= 1 << 3 ))");
    expect(result).toContainEqual(token("flags", tags.variableName));
    expect(result).toContainEqual(token("<<", tags.operator));
    expect(result).toContainEqual(token("3", tags.number));
    for (const script of [
      "((x=1<<n))",
      "for ((i = 1 << 4; i > (a * (b)); i--)); do :; done",
      "if (( a << 1 )); then :; fi",
      "ls && ! (( a << 1 ))",
      "x=$( (( a << 1 )) && id)",
      "case $a in b) ((x <<= 1)) ;; esac",
      "double() (( n = $1 << 1 ))",
      "x=${y:1<<2}",
      "x=$((1 << 2))",
    ])
      expect(codeAfter(script), script).toBe(true);
  });

  it("reads << in the subscript of an assigned array element as a shift", () => {
    const result = tokens("flags[1<<2]=x");
    expect(result).toContainEqual(token("<<", tags.operator));
    expect(result).toContainEqual(token("2", tags.number));
    for (const script of [
      "a[1 << 2]+=5",
      "  a[b[0]<<2]=5",
      'a["$i"<<1]=5',
      "a[$((i + 1))<<1]=5",
      "a[$i<<1]=5",
      "a[$(id -u)<<1]=5",
      "if true; then a[i<<1]=5; fi",
      "x=$(a[1<<2]=5; id)",
    ])
      expect(codeAfter(script), script).toBe(true);
  });

  it("still reads a heredoc after an array element or a bracket", () => {
    for (const script of [
      "a[0]=1; cat <<E",
      "echo a[1<<E]=5",
      "echo do a[1<<E]",
      'x "; a[" <<E',
      "a[0]=$(cat <<E",
      "a[$(wc -l <<E) + ${b[0]}]=5",
      "a[`wc -l <<E` + 1]=5",
    ]) {
      expect(tokens(script), script).not.toContainEqual(token("<<", tags.operator));
      expect(codeAfter(script), script).toBe(false);
    }
  });

  it("keeps a here-string in a subscript whole", () => {
    expect(tokens('a[$(wc -c <<<"$x")]=5')).toContainEqual(token("<<<", tags.operator));
  });

  it("still reads a heredoc in nested subshells and next to arithmetic", () => {
    for (const script of [
      "((cat <<E); (id))",
      "( (cat <<E) )",
      "(( a << 1 )) && cat <<E",
      "[[ $x =~ ((a|b)) ]] && cat <<E",
    ]) {
      expect(codeAfter(script), script).toBe(false);
      expect(codeAfter(`${script}\nit's\nE`), script).toBe(true);
    }
    expect(codeAfter("x=${ cat <<E\nit's\nE\n}")).toBe(true);
  });

  it("doesn't take other double parentheses for arithmetic", () => {
    for (const script of [
      "[[ $x =~ ((ab|c)) ]]",
      "[[ $x =~ d|((ab|c)) ]]",
      "[[ $x && ((-f ab || -d c)) ]]",
      "ls !((ab|c))",
      '((echo "ab))"); id)',
      "((echo ab \\)); id)",
    ]) {
      expect(tokens(script), script).not.toContainEqual(token("ab", tags.variableName));
      expect(codeAfter(`${script}\nid # it's`), script).toBe(true);
    }
    expect(tokens("[[ $x ]] && ((ab << 1))")).toContainEqual(token("ab", tags.variableName));
  });

  it("ends arithmetic with its line when the line is too long to read", () => {
    expect(codeAfter(`(( a = 1${" + 1".repeat(3000)} ))\nid # it's`)).toBe(true);
  });

  it("leaves single quotes, escaped dollars, comments and heredocs intact", () => {
    for (const doc of ["echo '$name ${count}'", 'echo "\\$name"', '# "${count}"', "cat <<'EOF'\n$name ${count}\nEOF"]) {
      expect(tokens(doc).some((item) => item.cls === openideaHighlightStyle.style([tags.special(tags.brace)]))).toBe(
        false,
      );
    }
  });
});
