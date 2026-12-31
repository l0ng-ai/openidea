import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxTree } from "@/test/syntax";
import { tagHighlighter, highlightTree, tags as t } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";

const styles = tagHighlighter([
  { tag: t.atom, class: "atom" },
  { tag: t.keyword, class: "math" },
  { tag: t.comment, class: "comment" },
  { tag: t.monospace, class: "code" },
  { tag: t.link, class: "link" },
  { tag: t.invalid, class: "invalid" },
]);

/** The math delimiters, comments, literal code and links in `source`. */
async function tokens(source: string) {
  const support = await loadSupport(findLanguageDescription("LaTeX", "a.tex")!);
  const state = EditorState.create({ doc: source, extensions: [support!] });
  const result: string[] = [];
  highlightTree(completedSyntaxTree(state), styles, (from, to, style) => {
    if (style !== "atom") result.push(`${style} ${source.slice(from, to).trim()}`);
  });
  return result;
}

describe("LaTeX mode", () => {
  it("keeps math, comments and environments", async () => {
    expect(await tokens("\\begin{align}[t] $x$ \\[y\\] % c\n\\end{align} \\% 5")).toEqual([
      "math $",
      "math $",
      "math \\[",
      "math \\]",
      "comment % c",
    ]);
  });

  it.each([
    "{verbatim}",
    "{verbatim*}",
    "{Verbatim}",
    "{BVerbatim}",
    "{lstlisting}",
    "{minted}{sh}",
    "{filecontents}{a.tex}",
    "{filecontents*}{a.tex}",
  ])("reads the body of %s as it is", async (begin) => {
    const name = /\w+\*?/.exec(begin)![0];
    expect(await tokens(`\\begin${begin}\n[a $x 5%\n\n\\verb|$ \\end{x}\n\\end{${name}} $y$`)).toEqual([
      "code [a $x 5%",
      "code \\verb|$ \\end{x}",
      "math $",
      "math $",
    ]);
  });

  it("reads the body of comment as a comment", async () => {
    expect(await tokens("\\begin{comment}\na $x\n\\end{comment}\n$y$")).toEqual(["comment a $x", "math $", "math $"]);
  });

  it("starts the body after the options", async () => {
    expect(
      await tokens(
        "\\begin{lstlisting}[language=C, % c\n  escapeinside={[}{]},\n  literate={$}{{\\$}}1]\nx = $a;\n\\end{lstlisting}\n$y$",
      ),
    ).toEqual(["comment % c", "math $", "code x = $a;", "math $", "math $"]);
    expect(await tokens("\\begin{minted}[linenos]{sh}\n{ $a; }\n\\end{minted} $y$")).toEqual([
      "code { $a; }",
      "math $",
      "math $",
    ]);
    expect(await tokens("\\begin{verbatim}[$x]\n\\end{verbatim}")).toEqual(["code [$x]"]);
  });

  it("finds the options after a line ending in a comment", async () => {
    expect(await tokens("\\begin{lstlisting}%\n[language=C]\n[$x]\n\\end{lstlisting} $y$")).toEqual([
      "comment %",
      "code [$x]",
      "math $",
      "math $",
    ]);
  });

  it("finds the required argument on the next line", async () => {
    expect(await tokens("\\begin{minted}[a]%\n  {sh}\n{$x}\n\\end{minted} $y$")).toEqual([
      "comment %",
      "code {$x}",
      "math $",
      "math $",
    ]);
  });

  it("does not take the start of an environment in a macro for one", async () => {
    expect(
      await tokens(
        "\\def\\a{\\begin{lstlisting}}\n\\def\\b{\\begin{Verbatim}[a=b]}\n\\def\\c{\\begin{minted}{sh}}\n$y$",
      ),
    ).toEqual(["math $", "math $"]);
  });

  it("starts afresh after a line too long to highlight", async () => {
    const long = "a".repeat(9_996);
    expect(await tokens(`${long} \\url{http://a.example/b}\nb $y$`)).toEqual(["math $", "math $"]);
    expect(await tokens(`${long} \\url{http://a.example/b}\n\nb $y$`)).toEqual(["math $", "math $"]);
  });

  it("ends options left open at a blank line or at the end of the environment", async () => {
    expect(await tokens("\\begin{lstlisting}[a\n\n$x\n\\end{lstlisting} $y$")).toEqual(["code $x", "math $", "math $"]);
    expect(await tokens("\\begin{lstlisting}[a\n\\end{lstlisting} $y$")).toEqual(["math $", "math $"]);
  });

  it("goes on with the group around the environment", async () => {
    expect(await tokens("{\\small\n\\begin{verbatim}\n}$\n\\end{verbatim}\n} a")).toEqual(["code }$"]);
  });

  it.each([
    ["\\verb|$x|", "|$x|"],
    ["\\verb*+5%+", "+5%+"],
    ["\\Verb[a=b]!$!", "!$!"],
    ["\\lstinline|$x|", "|$x|"],
    ["\\lstinline[language=C]{a{$}%}", "{a{$}%}"],
    ["\\lstinline{f{g{$x}}}", "{f{g{$x}}}"],
    ["\\lstinline{$a\\}b}", "{$a\\}b}"],
    ["\\mintinline{sh}{echo $x}", "{echo $x}"],
    ["\\mintinline[a]{sh}|$x|", "|$x|"],
  ])("reads the argument of %s as it is", async (source, code) => {
    expect(await tokens(`a ${source} $y$ % c`)).toEqual([`code ${code}`, "math $", "math $", "comment % c"]);
  });

  it("ends an unfinished argument with the line", async () => {
    expect(await tokens("\\verb|$x\n$y$")).toEqual(["code |$x", "math $", "math $"]);
    expect(await tokens("{\\lstinline{a\nb}} $y$")).toEqual(["math $", "math $"]);
    expect(await tokens("\\lstinline[a=b]%\n$y$")).toEqual(["comment %", "math $", "math $"]);
    expect(await tokens("\\verb\n$y$")).toEqual(["math $", "math $"]);
  });

  it("reads % # and $ in an address", async () => {
    expect(await tokens("\\url{http://a.example/x%20y#$z} $y$")).toEqual([
      "link http://a.example/x%20y#$z",
      "math $",
      "math $",
    ]);
    expect(await tokens("\\href[page=2]{a%20b}{text $y$} % c")).toEqual([
      "link a%20b",
      "math $",
      "math $",
      "comment % c",
    ]);
  });

  it.each([
    "\\let\\verb=\\x $y$ =",
    "\\def\\path{$y$}",
    "\\renewcommand*\\url{$y$}",
    "\\DeclareRobustCommand\\verb[1]{$y$}",
    "\\DeclareUrlCommand\\path{$y$}",
    "\\newrobustcmd*\\path{$y$}",
    "\\newcommand{\\sh}{\\mintinline{sh}} $y$",
    "\\url{} $y$",
    "\\verbatiminput{$y$}",
    "\\path (0,0) node {$y$};",
    "\\newcommand{\\url}{$y$}",
    "\\newcommand{\\x}{\\verb}$y$}",
  ])("reads %s as ordinary text", async (source) => {
    expect((await tokens(source)).filter((token) => !token.startsWith("invalid"))).toEqual(["math $", "math $"]);
  });
});
