import { describe, expect, it } from "vitest";
import { shellCommands } from "./commands";

const texts = (script: string) => shellCommands(script).map((c) => c.text);

describe("shellCommands", () => {
  it("keeps a pipeline and a list together and splits at separators", () => {
    expect(texts("a -x | b && c || d; e & f\ng |& h")).toEqual(["a -x | b && c || d", "e", "f", "g |& h"]);
    expect(texts("  ls -l  \n\n\tpwd\t")).toEqual(["ls -l", "pwd"]);
  });

  it("gives the range without the blanks and comments around it", () => {
    expect(shellCommands("  ls -l # all\n")).toEqual([{ from: 2, to: 7, text: "ls -l" }]);
  });

  it("joins continued lines", () => {
    expect(texts("tar \\\n  -x \\\n  -f a.tgz")).toEqual(["tar -x -f a.tgz"]);
    expect(texts("ab\\\ncd")).toEqual(["abcd"]);
    expect(texts("ls | # list\n  # more\n\n  wc -l &&\n  pwd")).toEqual(["ls | wc -l && pwd"]);
  });

  it("leaves out reserved words, conditions and headers", () => {
    expect(texts("if grep -q x f; then\n  ls\nelif ! test -f a; then pwd; else id; fi")).toEqual([
      "grep -q x f",
      "ls",
      "test -f a",
      "pwd",
      "id",
    ]);
    expect(texts("for f in *.txt; do cat $f; done > out\nwhile read -r x; do echo $x; done < <(ls)")).toEqual([
      "cat $f",
      "read -r x",
      "echo $x",
    ]);
    expect(texts("for ((i = 0; i < 3; i++)); do ls; done\nselect x in a b; do id; done")).toEqual(["ls", "id"]);
    expect(texts("time -p ls\ntime pwd\necho if then done")).toEqual(["ls", "pwd", "echo if then done"]);
  });

  it("reads functions, groups and subshells", () => {
    expect(texts("foo() { ls; }\nfunction bar { pwd; }\nfunction baz() {\n  id\n}\nqux ()\n{\n  w\n}")).toEqual([
      "ls",
      "pwd",
      "id",
      "w",
    ]);
    expect(texts("(cd a && ls) 2>&1 | wc\n{ id; } > f")).toEqual(["cd a && ls", "wc", "id"]);
    expect(texts('@test "adds" {\n  run add 1\n}')).toEqual(["run add 1"]);
  });

  it("ends a list before a compound command", () => {
    expect(texts("cat f | while read -r l; do echo $l; done | sort")).toEqual([
      "cat f",
      "read -r l",
      "echo $l",
      "sort",
    ]);
    expect(texts("ls || { id; exit 1; }\npwd && (w; id)")).toEqual(["ls", "id", "exit 1", "pwd", "w", "id"]);
    expect(texts("[[ -f a && $x =~ ^(b|c d)$ ]] && rm a\nls && [[ -d b ]]")).toEqual(["rm a", "ls"]);
    expect(texts("((i++))\n((x)) && ls")).toEqual(["ls"]);
  });

  it("skips case patterns", () => {
    const script = `case "$1" in
  # first) comment
  start | run) ls ;;
  (stop) id; pwd ;;
  "a b)") w ;&
  x*) (cd a; who) ;;&
  *)
    date
esac
hostname`;
    expect(texts(script)).toEqual(["ls", "id", "pwd", "w", "cd a", "who", "date", "hostname"]);
    expect(texts("case x in\n  a) ls ;;\nesac\nid # )")).toEqual(["ls", "id"]);
    expect(texts("(case x in a) ls;; esac)\npwd")).toEqual(["ls", "pwd"]);
  });

  it("does not split inside quotes, substitutions and expansions", () => {
    for (const command of [
      `echo "a; b $(ls "c; d" | wc) \\" e" 'f; # g'`,
      "echo $'it\\'s; x' `ls; pwd` a\\;b",
      'echo ${x:-a;b} "${y:-it\'s}" ${#z} $((1 + (2 << 3)))',
      "diff <(ls a; id) <(ls b) >&2 2>&1",
      "ls !(a|b).txt @(c|d) a#b",
      "ls &> out",
      "ls &>> out",
      "ls >| out",
      'cat <<< "$x" <&3',
    ])
      expect(texts(command), command).toEqual([command]);
    expect(texts('echo "a\nb"\nx=$(ls # it\'s\npwd)\nid')).toEqual(['echo "a\nb"', "x=$(ls # it's\npwd)", "id"]);
  });

  it("skips the text of here-documents", () => {
    expect(texts("cat <<EOF | wc\nit's; not\nEOF\nls")).toEqual(["cat <<EOF | wc", "ls"]);
    expect(texts("cat <<-'E F' &&\n\trm x\n\tE F\n  ls\npwd")).toEqual(["cat <<-'E F' && ls", "pwd"]);
    expect(texts('x="$(cat <<\\EOF\nit\'s "\nEOF\n)"\nls').at(-1)).toBe("ls");
    expect(texts("cat <<A <<B\na\nA\nb\nB\nls")).toEqual(["cat <<A <<B", "ls"]);
    expect(texts("cat <<EOF\nno end")).toEqual(["cat <<EOF", "no end"]);
  });

  it("leaves out arrays and what is not finished", () => {
    expect(texts("a=(b c)\ndeclare -a d=(\n  e\n) && ls\npwd")).toEqual(["ls", "pwd"]);
    expect(texts("ls\necho 'a\npwd")).toEqual(["ls"]);
    expect(texts('ls\necho "$(pwd')).toEqual(["ls"]);
    expect(texts("ls |")).toEqual(["ls"]);
    expect(texts("ls \\")).toEqual([]);
    expect(texts(") | ;; esac ls")).toEqual([]);
    expect(texts("")).toEqual([]);
  });

  it("takes other white space as part of a word, as the shell does", () => {
    for (const command of ["ls\u00a0-l", "echo a\fb", "\ufeffls", "ls\v", "a\rb"])
      expect(texts(command), JSON.stringify(command)).toEqual([command]);
  });

  it("reads a case inside a substitution", () => {
    for (const command of [
      "echo $(case a in a) ls;; (b | c) id;; esac) x",
      'echo "$(case $x in\n  "a)") ls ;;\n  *) (id) ;;\nesac)" x',
      "echo $(ls; if a; then case b in b) id; esac; fi) x",
      "echo $(echo case a in b) x",
    ])
      expect(texts(`${command}; pwd`), command).toEqual([command, "pwd"]);
  });

  it("reads loop lists on their own line, named coprocesses and negated subshells", () => {
    expect(texts("for f\nin a b; do ls; done")).toEqual(["ls"]);
    expect(texts("for f\ndo ls; done")).toEqual(["ls"]);
    expect(texts("coproc foo { ls; }\ncoproc cat f")).toEqual(["ls", "cat f"]);
    expect(texts("if !(grep -q x f); then ls; fi\nid && !(pwd)")).toEqual(["grep -q x f", "ls", "id", "pwd"]);
  });

  it("reads quotes in an expansion inside a string by its operator", () => {
    for (const command of [
      `v="\${line#*'"'}"`,
      `v="\${line//'}'/x} \${a[1]%'"'}"`,
      `v="\${line:-it's} \${1-'} \${a[@]+'}"`,
      `v="\${1:-\${NAME:-can't tell}}"`,
    ])
      expect(texts(`${command}\nls`), command).toEqual([command, "ls"]);
  });

  it("ends a list before a negated or timed compound command, and before an array", () => {
    expect(texts("ls && ! { id; }\nls && time -p { id; }")).toEqual(["ls", "id", "ls", "id"]);
    expect(texts("make && ! (cd a; ls)\nls | ! if a; then b; fi")).toEqual(["make", "cd a", "ls", "ls", "a", "b"]);
    expect(texts("ls && ! grep x f")).toEqual(["ls && ! grep x f"]);
    expect(texts("mkdir x && files=(a b) && id\nls")).toEqual(["mkdir x", "id", "ls"]);
  });

  it("finds a case in a substitution at any indentation and after any reserved word", () => {
    const indent = " ".repeat(30);
    for (const command of [
      `x=$(\n${indent}case $y in\n${indent}a) ls ;;\n${indent}esac\n)`,
      "x=$(if case $a in b) c;; esac; then d; fi)",
      "x=$(! case $a in b) c;; esac)",
    ])
      expect(texts(`${command}\nid`), command).toEqual([command, "id"]);
  });

  it("does not take a shift for a here-document", () => {
    expect(texts("m=$((1 << 3))\ncat <<EOF\n3\nEOF\nls")).toEqual(["m=$((1 << 3))", "cat <<EOF", "ls"]);
    expect(texts("(( m = (1 << n) ))\nls\nn\npwd")).toEqual(["ls", "n", "pwd"]);
  });

  it("reads # in a pattern, and comments and quotes in a test", () => {
    expect(texts("[[ $l =~ ^[[:space:]]*(#|$) ]] && continue\nls *(#|b)\npwd")).toEqual([
      "continue",
      "ls *(#|b)",
      "pwd",
    ]);
    const command = 'n=$(while read -r l; do [[ $l =~ ^(#|$) ]] || echo "$l"; done < f)';
    expect(texts(`${command}\nls`)).toEqual([command, "ls"]);
    expect(texts("if [[ -f a && # don't care\n  -f b ]]; then\n  ls\nfi")).toEqual(["ls"]);
  });

  it("takes name=() for an array and name() for a function", () => {
    expect(texts("local files=() dir=$1\na+=() && ls\nf() { id; }")).toEqual(["ls", "id"]);
  });

  it("looks for the missing end of a here-document once", () => {
    const lines = 40_000;
    const started = performance.now();
    expect(shellCommands("cat <<X\n".repeat(lines))).toHaveLength(lines);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
