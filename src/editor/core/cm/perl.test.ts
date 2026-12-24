import { describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";

const highlighter = tagHighlighter([
  { tag: t.comment, class: "comment" },
  { tag: t.string, class: "string" },
  { tag: t.special(t.string), class: "special" },
  { tag: t.bracket, class: "words" },
  { tag: t.keyword, class: "keyword" },
]);

const support = (await loadSupport(findLanguageDescription(null, "main.pl")!))!;

function styles(state: EditorState) {
  const out: string[] = [];
  highlightTree(completedSyntaxTree(state), highlighter, (from, to, style) =>
    out.push(`${style} ${state.doc.sliceString(from, to)}`),
  );
  return out;
}
const highlight = (doc: string) => styles(EditorState.create({ doc, extensions: [support] }));

/** A line that reads the same after every construct that ended where Perl ends it. */
const NEXT = "print 'next';";
const NEXT_STYLES = ["keyword print", "string 'next'"];

describe("Perl POD", () => {
  it.each(["=pod", "=head1 NAME", "=over 4", "=begin html", "=encoding utf8", "=item * one"])(
    "reads %s … =cut as a comment",
    (command) => {
      expect(highlight(`${command}\n\nIt's "quoted\n\n=cut\n${NEXT}`)).toEqual([
        `comment ${command}`,
        `comment It's "quoted`,
        "comment =cut",
        ...NEXT_STYLES,
      ]);
    },
  );

  it("ends only at a =cut command in the first column", () => {
    expect(highlight(`=pod\n =cut\n=cute\n=cut back to code\n${NEXT}`)).toEqual([
      "comment =pod",
      "comment  =cut",
      "comment =cute",
      "comment =cut back to code",
      ...NEXT_STYLES,
    ]);
  });

  it("does not open a block at a lone =cut", () => {
    expect(highlight(`=cut\n${NEXT}`)).toEqual(["comment =cut", ...NEXT_STYLES]);
  });

  it.each([
    "my %seen\n=map { $_ => 1 } @list;",
    "my ($x, $y)\n=split /,/;",
    "$_\n=lc $x;",
    "@ARGV\n=map { $_ } @x;",
    "$h{a}\n=lc $x;",
    "$o->{k}[0]{a}\n=lc $x;",
  ])("reads a continued assignment as code: %j", (source) => {
    const out = highlight(`${source}\n${NEXT}`);
    expect(out.filter((s) => s.startsWith("comment"))).toEqual([]);
    expect(out.slice(-2)).toEqual(NEXT_STYLES);
  });

  it("leaves assignments and strings alone", () => {
    expect(highlight(`$x\n  =lc $y;\n${NEXT}`)).toEqual(["keyword lc", ...NEXT_STYLES]);
    expect(highlight(`q{\n=pod\n};\n${NEXT}`)).toEqual(["string q{", "string =pod", "string }", ...NEXT_STYLES]);
    expect(highlight(`print "\n=pod\n";\n${NEXT}`)).toEqual([
      "keyword print",
      'string "',
      "string =pod",
      'string "',
      ...NEXT_STYLES,
    ]);
  });
});

describe("Perl heredocs", () => {
  it.each([
    ["print <<~EOT;\n  Press q, don't\n  EOT", ["string   Press q, don't", "string   EOT"]],
    ["print <<'E E';\nit's\nE E", ["string it's", "string E E"]],
    ["print <<A, <<\"B\";\nit's\nA\nB's\nB", ["string it's", "string A", "string B's", "string B"]],
    ["print <<EOT;\n=pod\n EOT\nEOT", ["string =pod", "string  EOT", "string EOT"]],
  ])("reads the body of %j", (source, body) => {
    const out = highlight(`${source}\n${NEXT}`);
    expect(out.slice(-body.length - 2)).toEqual([...body, ...NEXT_STYLES]);
  });

  it("reads the rest of the opening line as code", () => {
    expect(highlight(`foo(<<EOT, "x") if 1;\nEOT\n${NEXT}`)).toEqual([
      "string <<EOT",
      'string "x"',
      "keyword if",
      "string EOT",
      ...NEXT_STYLES,
    ]);
  });

  it("reads a format up to its lone dot", () => {
    expect(highlight(`format STDOUT =\nQty y | it's\n$d\n.\n${NEXT}`)).toEqual([
      "keyword format STDOUT =",
      "string Qty y | it's",
      "string $d",
      "string .",
      ...NEXT_STYLES,
    ]);
  });

  it("leaves shifts alone", () => {
    expect(highlight(`$x << 2; $x <<= 1; 1 <<$y;\n${NEXT}`)).toEqual(NEXT_STYLES);
  });
});

describe("Perl quote-like operators", () => {
  it.each([
    ["string", "q{a {b} '}"],
    ["string", 'qq(a (b) ")'],
    ["string", "q<a <b> '>"],
    ["string", "q[a [b [c]] ']"],
    ["string", "q{a \\{ '}"],
    ["string", "q|it's|"],
    ["string", "q#it's#"],
    ["string", "q {it's}"],
    ["words", "qw(a (b) ')"],
    ["words", "qw (it's)"],
    ["special", "qr{^\\d{2}'}x"],
    ["special", "m{a{2}'}gc"],
    ["special", "m#'#"],
    ["special", "qx{echo ${x}'}"],
    ["special", "s/'/\"/g"],
    ["special", "s|'|\"|gr"],
    ["special", "s,',\","],
    ["special", "tr/'/\"/d"],
  ])("ends the %s %s where Perl does", (style, source) => {
    expect(highlight(`${source};\n${NEXT}`)).toEqual([`${style} ${source}`, ...NEXT_STYLES]);
  });

  it("reads both parts of a bracketed substitution", () => {
    expect(highlight(`s{a{2}'}{b{'}}e;\n${NEXT}`)).toEqual(["special s{a{2}'}{b{'}}e", ...NEXT_STYLES]);
    expect(highlight(`s(') /"/;\n${NEXT}`)).toEqual(["special s(')", 'special /"/', ...NEXT_STYLES]);
    expect(highlight(`s{'} # don't\n  {"}x;\n${NEXT}`)).toEqual([
      "special s{'}",
      "comment # don't",
      'special {"}x',
      ...NEXT_STYLES,
    ]);
  });

  it("spans lines", () => {
    expect(highlight(`q{a {\n'} b\n};\n${NEXT}`)).toEqual(["string q{a {", "string '} b", "string }", ...NEXT_STYLES]);
  });

  it.each([
    "%h = (s => 1, y => 2, q => 3);",
    "$h{s}; $h{y}; $h{q};",
    "$cgi->q(1); Foo::s(1);",
    "-s $file; -s ($file);",
    "$q / $s / $y;",
    "$#s / 2;",
    "$$s / 60;",
    "$x / $s / 2;",
    "($x) / 2 / $y;",
    "@{$s} / 2;",
    "$x = $y\n  / $count . ' km/h';",
    "$r = $& / 2 . ' m/s';",
    "$i++ / 2 / 3;",
    "$o->split / 2;",
    "$o->\ns(1);",
    "local ${/};",
  ])("does not start one in %s", (source) => {
    const out = highlight(`${source}\n${NEXT}`);
    expect(out.slice(-2)).toEqual(NEXT_STYLES);
    expect(out.filter((s) => /^(?:words|special)/.test(s))).toEqual([]);
  });

  it.each([
    ["if (/don't/i) {}", "/don't/i"],
    ["split /\\s*'/, $_;", "/\\s*'/"],
    ["if (/a'/ .. /b'/) {}", "/b'/"],
    ["$x && /\\/s,'/;", "/\\/s,'/"],
  ])("reads the match in %s", (source, match) => {
    const out = highlight(`${source}\n${NEXT}`);
    expect(out).toContain(`special ${match}`);
    expect(out.slice(-2)).toEqual(NEXT_STYLES);
  });

  it("reads a match over several lines", () => {
    expect(highlight(`if (/\n  \\s+(\\w')\n/x) { m/'/ }\n${NEXT}`)).toEqual([
      "keyword if",
      "special /",
      "special   \\s+(\\w')",
      "special /x",
      "special m/'/",
      ...NEXT_STYLES,
    ]);
  });

  it("does not take a declared name for one", () => {
    expect(highlight(`sub s { 1 }\n${NEXT}`)).toEqual(["keyword sub", ...NEXT_STYLES]);
    expect(highlight(`sub\ny { 1 }\n${NEXT}`)).toEqual(["keyword sub", ...NEXT_STYLES]);
    expect(highlight(`method y { 1 }\n${NEXT}`)).toEqual(NEXT_STYLES);
  });

  it("reads a reference to a quoted string", () => {
    expect(highlight(`\\q{it's};\n${NEXT}`)).toEqual(["string q{it's}", ...NEXT_STYLES]);
  });

  it("gives up on an unfinished second part", () => {
    expect(highlight(`s{a};\n${NEXT}`)).toEqual(["special s{a}", ...NEXT_STYLES]);
  });

  it("reparses after an edit inside a nested bracket", () => {
    const filler = "my $x = 1;\n".repeat(400);
    const doc = `${filler}q{a {b\n'} c\n};\n${NEXT}`;
    const before = EditorState.create({ doc, extensions: [support] });
    ensureSyntaxTree(before, doc.length, 5000);
    const after = before.update({ changes: { from: filler.length + 5, insert: "x" } }).state;
    expect(styles(after)).toEqual(highlight(after.doc.toString()));
    expect(styles(after).slice(-2)).toEqual(NEXT_STYLES);
  });
});
