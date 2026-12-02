import { beforeAll, describe, expect, it } from "vitest";
import { NodeSet, NodeType, Tree } from "@lezer/common";
import { javascript } from "@codemirror/lang-javascript";
import {
  codeFolding,
  ensureSyntaxTree,
  foldEffect,
  highlightingFor,
  syntaxHighlighting,
  syntaxTree,
  unfoldEffect,
  type LanguageSupport,
} from "@codemirror/language";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { EditorSettings } from "@/platform/ipc";
import { completedSyntaxState } from "@/test/syntax";
import { openideaHighlightStyle } from "./highlight";
import { findLanguageDescription, loadSupport } from "./languages";
import { rainbowBrackets } from "./rainbowBrackets";
import {
  DEFAULT_YAML_KEY_COLORS,
  rainbowYamlKeyColors,
  rainbowYamlKeyDecorations,
  rainbowYamlKeyMarks,
  rainbowYamlKeys,
  yamlKeyColorIndex,
  yamlKeyRanges,
} from "./rainbowYamlKeys";
import { renderLineContent } from "./renderLineContent";
import { HEAVY_LIMIT, heavyExtension } from "./setup";
import { openideaTheme } from "./theme";

/** A syntax node the characterization tests assert on. Ancestors run from the parent to the root. */
interface Observed {
  text: string;
  from: number;
  to: number;
  ancestors: readonly string[];
  child: string | null;
}

let parseYaml: (source: string) => Tree;
let yamlSupport: LanguageSupport;

beforeAll(async () => {
  const description = findLanguageDescription("YAML", "/p/application.yml");
  expect(description?.name).toBe("YAML");
  const support = await loadSupport(description!);
  yamlSupport = support!;
  const parser = yamlSupport.language.parser;
  parseYaml = (source) => parser.parse(source);
});

function observed(tree: Tree, source: string, name: string): Observed[] {
  const found: Observed[] = [];
  tree.iterate({
    enter(node) {
      if (node.name !== name) return;
      const ancestors: string[] = [];
      for (let parent = node.node.parent; parent; parent = parent.parent) ancestors.push(parent.name);
      found.push({
        text: source.slice(node.from, node.to),
        from: node.from,
        to: node.to,
        ancestors,
        child: node.node.firstChild?.name ?? null,
      });
    },
  });
  return found;
}

function mappings(ancestors: readonly string[]): string[] {
  return ancestors.filter((name) => name === "BlockMapping" || name === "FlowMapping");
}

/** Source offset of the nth occurrence, so a parser range can be compared with the written text. */
function at(source: string, text: string, nth = 0): { from: number; to: number } {
  let from = -1;
  for (let i = 0; i <= nth; i++) from = source.indexOf(text, from + 1);
  return { from, to: from + text.length };
}

describe("YAML syntax tree", () => {
  it("puts root mapping keys under one BlockMapping", () => {
    const source = "spring: test\nserver: test\n";
    const keys = observed(parseYaml(source), source, "Key");
    expect(keys.map((key) => key.text)).toEqual(["spring", "server"]);
    expect(keys.map((key) => [key.from, key.to])).toEqual([
      [at(source, "spring").from, at(source, "spring").to],
      [at(source, "server").from, at(source, "server").to],
    ]);
    expect(keys.every((key) => key.child === "Literal")).toBe(true);
    expect(mappings(keys[0]!.ancestors)).toEqual(["BlockMapping"]);
    expect(mappings(keys[1]!.ancestors)).toEqual(mappings(keys[0]!.ancestors));
    expect(keys[0]!.ancestors).toEqual(["Pair", "BlockMapping", "Document", "Stream"]);
  });

  it("nests mapping ancestors for nested block mappings", () => {
    const source = "spring:\n  datasource:\n    url: localhost\n    username: admin\nserver:\n  port: 8080\n";
    const keys = observed(parseYaml(source), source, "Key");
    const byText = Object.fromEntries(keys.map((key) => [key.text, key]));
    expect(mappings(byText.spring!.ancestors)).toEqual(["BlockMapping"]);
    expect(mappings(byText.datasource!.ancestors)).toEqual(["BlockMapping", "BlockMapping"]);
    expect(mappings(byText.url!.ancestors)).toEqual(["BlockMapping", "BlockMapping", "BlockMapping"]);
    expect(mappings(byText.username!.ancestors)).toEqual(mappings(byText.url!.ancestors));
    expect(mappings(byText.server!.ancestors)).toEqual(mappings(byText.spring!.ancestors));
    expect(mappings(byText.port!.ancestors)).toEqual(mappings(byText.datasource!.ancestors));
    expect(byText.url!.from).toBe(at(source, "url").from);
    expect(byText.username!.to).toBe(at(source, "username").to);
  });

  it("does not treat a sequence or its items as a mapping level", () => {
    const source = "services:\n  - name: api\n    port: 8080\n  - name: worker\n    port: 8081\n";
    const keys = observed(parseYaml(source), source, "Key");
    const services = keys[0]!;
    const firstName = keys[1]!;
    const firstPort = keys[2]!;
    const secondName = keys[3]!;
    const secondPort = keys[4]!;
    expect(keys.map((key) => key.text)).toEqual(["services", "name", "port", "name", "port"]);
    expect(services.ancestors).not.toContain("BlockSequence");
    expect(services.ancestors).not.toContain("Item");
    expect(firstName.ancestors).toEqual([
      "Pair",
      "BlockMapping",
      "Item",
      "BlockSequence",
      "Pair",
      "BlockMapping",
      "Document",
      "Stream",
    ]);
    expect(mappings(firstName.ancestors)).toEqual(["BlockMapping", "BlockMapping"]);
    expect(firstPort.ancestors).toEqual(firstName.ancestors);
    expect(secondName.ancestors).toEqual(firstName.ancestors);
    expect(secondPort.ancestors).toEqual(firstName.ancestors);
    expect(mappings(services.ancestors)).toEqual(["BlockMapping"]);
  });

  it("nests flow mappings without using indentation", () => {
    const source = "server: {host: localhost, config: {port: 8080}}\n";
    const keys = observed(parseYaml(source), source, "Key");
    const [server, host, config, port] = keys;
    expect(keys.map((key) => key.text)).toEqual(["server", "host", "config", "port"]);
    expect(mappings(server!.ancestors)).toEqual(["BlockMapping"]);
    expect(mappings(host!.ancestors)).toEqual(["FlowMapping", "BlockMapping"]);
    expect(mappings(config!.ancestors)).toEqual(mappings(host!.ancestors));
    expect(mappings(port!.ancestors)).toEqual(["FlowMapping", "FlowMapping", "BlockMapping"]);
    expect(host!.ancestors).toContain("FlowMapping");
    expect(host!.ancestors).not.toContain("BlockSequence");
    expect(port!.from).toBe(at(source, "port").from);
  });

  it("includes the quotes in a quoted key range", () => {
    const source = "\"server-name\": localhost\n'server-port': 8080\n";
    const keys = observed(parseYaml(source), source, "Key");
    const quoted = observed(parseYaml(source), source, "QuotedLiteral");
    expect(keys.map((key) => key.text)).toEqual(['"server-name"', "'server-port'"]);
    expect(keys.map((key) => key.child)).toEqual(["QuotedLiteral", "QuotedLiteral"]);
    expect(quoted.map((node) => [node.from, node.to])).toEqual(keys.map((key) => [key.from, key.to]));
    expect(keys[0]).toMatchObject(at(source, '"server-name"'));
    expect(keys[1]).toMatchObject(at(source, "'server-port'"));
    expect(mappings(keys[0]!.ancestors)).toEqual(["BlockMapping"]);
    expect(mappings(keys[1]!.ancestors)).toEqual(["BlockMapping"]);
  });

  it("keeps comments out of mapping keys", () => {
    const source = "# fakeKey: fakeValue\nserver:\n  port: 8080 # comment\n";
    const tree = parseYaml(source);
    const keys = observed(tree, source, "Key");
    const comments = observed(tree, source, "Comment");
    expect(keys.map((key) => key.text)).toEqual(["server", "port"]);
    expect(comments.map((comment) => comment.text)).toEqual(["# fakeKey: fakeValue", "# comment"]);
    expect(comments[0]!.ancestors).toEqual(["BlockMapping", "Document", "Stream"]);
    expect(comments[1]!.ancestors).toEqual(["Stream"]);
    expect(comments.every((comment) => comment.child !== "Key")).toBe(true);
    expect(keys.some((key) => key.text.includes("fakeKey"))).toBe(false);
  });

  it.each(["|", ">"])("does not read mapping keys out of a %s block scalar", (marker) => {
    const source = `description: ${marker}\n  fakeKey: fakeValue\n  anotherKey: anotherValue\nserver:\n  port: 8080\n`;
    const tree = parseYaml(source);
    const keys = observed(tree, source, "Key");
    const bodies = observed(tree, source, "BlockLiteralContent");
    expect(keys.map((key) => key.text)).toEqual(["description", "server", "port"]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.text).toContain("fakeKey: fakeValue");
    expect(bodies[0]!.text).toContain("anotherKey: anotherValue");
    expect(bodies[0]!.ancestors[0]).toBe("BlockLiteral");
    expect(keys.some((key) => bodies[0]!.from <= key.from && key.to <= bodies[0]!.to)).toBe(false);
  });

  it("gives each YAML document its own mapping hierarchy", () => {
    const source = "---\nspring:\n  name: first\n---\nserver:\n  name: second\n";
    const tree = parseYaml(source);
    const documents = observed(tree, source, "Document");
    const keys = observed(tree, source, "Key");
    expect(documents).toHaveLength(2);
    const inside = (key: Observed) => documents.findIndex((doc) => doc.from <= key.from && key.to <= doc.to);
    expect(keys.map((key) => key.text)).toEqual(["spring", "name", "server", "name"]);
    expect(keys.map(inside)).toEqual([0, 0, 1, 1]);
    expect(mappings(keys[0]!.ancestors)).toEqual(["BlockMapping"]);
    expect(mappings(keys[2]!.ancestors)).toEqual(["BlockMapping"]);
    expect(mappings(keys[1]!.ancestors)).toEqual(["BlockMapping", "BlockMapping"]);
    expect(mappings(keys[3]!.ancestors)).toEqual(mappings(keys[1]!.ancestors));
    expect(keys.every((key) => key.ancestors.filter((name) => name === "Document").length === 1)).toBe(true);
  });

  it("parses anchors, aliases and a merge key as themselves", () => {
    const source = "defaults: &defaults\n  timeout: 1000\nservice:\n  <<: *defaults\n  name: api\n";
    const tree = parseYaml(source);
    const keys = observed(tree, source, "Key");
    const anchors = observed(tree, source, "Anchor");
    const aliases = observed(tree, source, "Alias");
    expect(keys.map((key) => key.text)).toEqual(["defaults", "timeout", "service", "<<", "name"]);
    expect(keys.find((key) => key.text === "<<")!.child).toBe("Literal");
    expect(keys.find((key) => key.text === "timeout")!.ancestors).toContain("Anchored");
    expect(anchors.map((node) => node.text)).toEqual(["&defaults"]);
    expect(aliases.map((node) => node.text)).toEqual(["*defaults"]);
    expect(aliases[0]!.ancestors).not.toContain("Key");
    expect(mappings(keys.find((key) => key.text === "<<")!.ancestors)).toEqual(["BlockMapping", "BlockMapping"]);
    expect(mappings(keys.find((key) => key.text === "name")!.ancestors)).toEqual(
      mappings(keys.find((key) => key.text === "<<")!.ancestors),
    );
  });

  it("keeps keys of an unfinished mapping", () => {
    const source = "spring:\n  datasource:\n    url:\n";
    const keys = observed(parseYaml(source), source, "Key");
    expect(keys.map((key) => key.text)).toEqual(["spring", "datasource", "url"]);
    expect(mappings(keys[2]!.ancestors)).toEqual(["BlockMapping", "BlockMapping", "BlockMapping"]);
    expect(keys[2]!.child).toBe("Literal");
    expect(keys[2]).toMatchObject(at(source, "url"));
  });

  it("records an error node when a flow sequence is left open", () => {
    const source = "server: [1, 2\nport: 3\n";
    const tree = parseYaml(source);
    const keys = observed(tree, source, "Key");
    const errors: Array<{ from: number; to: number }> = [];
    tree.iterate({
      enter(node) {
        if (node.type.isError) errors.push({ from: node.from, to: node.to });
      },
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(keys.map((key) => key.text)).toEqual(["server", "2\nport"]);
    expect(keys[0]!.child).toBe("Literal");
    expect(keys[1]!.ancestors).toContain("FlowSequence");
    expect(mappings(keys[1]!.ancestors)).toContain("FlowMapping");
  });

  it("does not make a following key a child just because it is written at the margin", () => {
    const source = "server:\nport: 1\n";
    const keys = observed(parseYaml(source), source, "Key");
    expect(keys.map((key) => key.text)).toEqual(["server", "port"]);
    expect(mappings(keys[0]!.ancestors)).toEqual(["BlockMapping"]);
    expect(mappings(keys[1]!.ancestors)).toEqual(["BlockMapping"]);
  });

  it("adds one BlockMapping ancestor per nested mapping through eight levels", () => {
    const source = "a:\n  b:\n    c:\n      d:\n        e:\n          f:\n            g:\n              h: 1\n";
    const keys = observed(parseYaml(source), source, "Key");
    expect(keys.map((key) => key.text)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
    keys.forEach((key, index) => {
      expect(mappings(key.ancestors)).toEqual(Array.from({ length: index + 1 }, () => "BlockMapping"));
    });
    expect(mappings(keys[7]!.ancestors)).toHaveLength(8);
  });

  it("parses an explicit key as a Key and leaves the question mark outside it", () => {
    const source = "? explicit\n: value\n";
    const keys = observed(parseYaml(source), source, "Key");
    expect(keys).toHaveLength(1);
    expect(keys[0]!.text).toBe("explicit");
    expect(keys[0]!.child).toBe("Literal");
    expect(keys[0]).toMatchObject(at(source, "explicit"));
    expect(source.slice(0, keys[0]!.from)).toBe("? ");
    expect(mappings(keys[0]!.ancestors)).toEqual(["BlockMapping"]);
  });

  it("parses a flow sequence used as a complex key as one Key", () => {
    const source = "? [a, b]\n: pair\n";
    const keys = observed(parseYaml(source), source, "Key");
    expect(keys.map((key) => key.text)).toEqual(["[a, b]"]);
    expect(keys[0]!.child).toBe("FlowSequence");
    expect(keys[0]).toMatchObject(at(source, "[a, b]"));
    expect(observed(parseYaml(source), source, "Literal").map((node) => node.text)).toEqual(["a", "b", "pair"]);
  });

  it("parses a nested key inside a flow mapping used as a complex key", () => {
    const source = "? {x: 1}\n: mapped\n";
    const keys = observed(parseYaml(source), source, "Key");
    expect(keys.map((key) => [key.text, key.child])).toEqual([
      ["{x: 1}", "FlowMapping"],
      ["x", "Literal"],
    ]);
    expect(keys[1]!.ancestors).toContain("Key");
    expect(mappings(keys[1]!.ancestors)[0]).toBe("FlowMapping");
  });

  it("parses a block scalar used as an explicit key", () => {
    const source = "? |\n  multi\n: value\n";
    const tree = parseYaml(source);
    const keys = observed(tree, source, "Key");
    const bodies = observed(tree, source, "BlockLiteralContent");
    expect(keys).toHaveLength(1);
    expect(keys[0]!.child).toBe("BlockLiteral");
    expect(keys[0]!.text).toBe("|\n  multi");
    expect(bodies.map((body) => body.text)).toEqual(["  multi"]);
    expect(bodies[0]!.ancestors[0]).toBe("BlockLiteral");
  });
});

function collected(source: string, from = 0, to = source.length, colors = DEFAULT_YAML_KEY_COLORS) {
  return yamlKeyRanges(parseYaml(source), from, to, colors).map((range) => ({
    text: source.slice(range.from, range.to),
    ...range,
  }));
}

describe("rainbow YAML keys", () => {
  it("gives root mapping keys depth 0 and the same color", () => {
    const source = "spring: test\nserver: test\n";
    expect(collected(source)).toEqual([
      { text: "spring", from: 0, to: 6, depth: 0, colorIndex: 1 },
      { text: "server", from: 13, to: 19, depth: 0, colorIndex: 1 },
    ]);
    expect(source.slice(6, 8)).toBe(": ");
  });

  it("gives nested keys a deeper index and keeps siblings together", () => {
    const source = "spring:\n  datasource:\n    url: localhost\n    username: admin\nserver:\n  port: 8080\n";
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["spring", 0, 1],
      ["datasource", 1, 2],
      ["url", 2, 3],
      ["username", 2, 3],
      ["server", 0, 1],
      ["port", 1, 2],
    ]);
  });

  it("gives the same name a different color at a different mapping depth", () => {
    const source = "name: a\nserver:\n  name: b\n";
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["name", 0, 1],
      ["server", 0, 1],
      ["name", 1, 2],
    ]);
  });

  it("does not add a mapping level for a sequence or its scalar items", () => {
    const source = "services:\n  - name: api\n    port: 8080\n  - name: worker\n    port: 8081\n";
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["services", 0, 1],
      ["name", 1, 2],
      ["port", 1, 2],
      ["name", 1, 2],
      ["port", 1, 2],
    ]);
    expect(collected("services:\n  - one\n  - two\n").map((range) => range.text)).toEqual(["services"]);
  });

  it("counts a flow mapping without indentation", () => {
    const source = "server: {host: localhost, config: {port: 8080}}\n";
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["server", 0, 1],
      ["host", 1, 2],
      ["config", 1, 2],
      ["port", 2, 3],
    ]);
  });

  it("counts a flow mapping nested inside a block mapping", () => {
    const source = "server:\n  config: {port: 8080, inner: {host: localhost}}\n";
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["server", 0, 1],
      ["config", 1, 2],
      ["port", 2, 3],
      ["inner", 2, 3],
      ["host", 3, 4],
    ]);
  });

  it("uses the quoted literal range, including the quotes", () => {
    const source = '"server-name": localhost\n\'server-port\': 8080\n"": empty\n';
    expect(collected(source).map((range) => [range.text, range.depth])).toEqual([
      ['"server-name"', 0],
      ["'server-port'", 0],
      ['""', 0],
    ]);
    expect(collected(source)[0]).toMatchObject(at(source, '"server-name"'));
  });

  it("colors an explicit scalar key and leaves the question mark outside the range", () => {
    const source = "? explicit\n: value\n";
    const [key] = collected(source);
    expect(key).toMatchObject({ text: "explicit", depth: 0, colorIndex: 1 });
    expect(source.slice(0, key!.from)).toBe("? ");
    expect(source[key!.to]).toBe("\n");
  });

  it("colors only the scalar keys current highlighting paints inside complex keys", () => {
    const source = "? explicit\n: value\n? [a, b]\n: pair\n? {x: 1}\n: mapped\n? |\n  multi\n: value\n";
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["explicit", 0, 1],
      ["x", 1, 2],
    ]);
  });

  it("emits no range for comments or values", () => {
    const source = "# fakeKey: fakeValue\nserver:\n  port: 8080 # comment\n";
    expect(collected(source).map((range) => range.text)).toEqual(["server", "port"]);
  });

  it.each(["|", ">"])("emits no range for text inside a %s block scalar", (marker) => {
    const source = `description: ${marker}\n  fakeKey: fakeValue\n  anotherKey: anotherValue\nserver:\n  port: 8080\n`;
    expect(collected(source).map((range) => [range.text, range.depth])).toEqual([
      ["description", 0],
      ["server", 0],
      ["port", 1],
    ]);
  });

  it("restarts mapping depth in each YAML document", () => {
    const source = "---\nspring:\n  name: first\n---\nserver:\n  name: second\n";
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["spring", 0, 1],
      ["name", 1, 2],
      ["server", 0, 1],
      ["name", 1, 2],
    ]);
  });

  it("colors a merge key and leaves anchors and aliases uncolored", () => {
    const source = "defaults: &defaults\n  timeout: 1000\nservice:\n  <<: *defaults\n  name: api\n";
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["defaults", 0, 1],
      ["timeout", 1, 2],
      ["service", 0, 1],
      ["<<", 1, 2],
      ["name", 1, 2],
    ]);
  });

  it("does not color a key whose literal is wrapped by an anchor or a tag", () => {
    expect(collected("&id server: localhost\n")).toEqual([]);
    expect(collected("!!str server: localhost\n")).toEqual([]);
    expect(collected("!custom server: localhost\n")).toEqual([]);
    expect(collected('!!str "server-name": localhost\n')).toEqual([]);
    expect(collected("server: !!str localhost\n").map((range) => range.text)).toEqual(["server"]);
    expect(collected("server: &id localhost\n").map((range) => range.text)).toEqual(["server"]);
    expect(collected("service:\n  !!str name: api\n").map((range) => [range.text, range.depth])).toEqual([
      ["service", 0],
    ]);
  });

  it("assigns depth through eight mapping levels and cycles palettes 2 through 5", () => {
    const source = "a:\n  b:\n    c:\n      d:\n        e:\n          f:\n            g:\n              h: 1\n";
    const got = collected(source);
    expect(got.map((range) => range.depth)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    for (let i = 1; i < got.length; i++) expect(got[i]!.from).toBeGreaterThan(got[i - 1]!.from);
    expect(collected(source, 0, source.length, 2).map((range) => range.colorIndex)).toEqual([1, 2, 1, 2, 1, 2, 1, 2]);
    expect(collected(source, 0, source.length, 3).map((range) => range.colorIndex)).toEqual([1, 2, 3, 1, 2, 3, 1, 2]);
    expect(collected(source, 0, source.length, 4).map((range) => range.colorIndex)).toEqual([1, 2, 3, 4, 1, 2, 3, 4]);
    expect(collected(source, 0, source.length, 5).map((range) => range.colorIndex)).toEqual([1, 2, 3, 4, 5, 1, 2, 3]);
  });

  it("cycles a palette and clamps an out-of-range palette the way bracket colors do", () => {
    expect([0, 1, 2, 3, 4, 5].map((depth) => yamlKeyColorIndex(depth, 2))).toEqual([1, 2, 1, 2, 1, 2]);
    expect([0, 1, 2, 3, 4, 5].map((depth) => yamlKeyColorIndex(depth, 3))).toEqual([1, 2, 3, 1, 2, 3]);
    expect([0, 1, 2, 3, 4, 5].map((depth) => yamlKeyColorIndex(depth, 4))).toEqual([1, 2, 3, 4, 1, 2]);
    expect([0, 1, 2, 3, 4, 5].map((depth) => yamlKeyColorIndex(depth, 5))).toEqual([1, 2, 3, 4, 5, 1]);
    expect(yamlKeyColorIndex(4)).toBe(5);
    expect(yamlKeyColorIndex(1, 1)).toBe(2);
    expect(yamlKeyColorIndex(2, 1)).toBe(1);
    expect(yamlKeyColorIndex(4, 9)).toBe(5);
    expect(yamlKeyColorIndex(5, 9)).toBe(1);
    expect(yamlKeyColorIndex(1, -4)).toBe(2);
    expect(yamlKeyColorIndex(2, 2.4)).toBe(1);
    expect(yamlKeyColorIndex(2, 2.6)).toBe(3);
    expect(yamlKeyColorIndex(0, Number.NaN)).toBe(1);
    expect(yamlKeyColorIndex(5, Number.POSITIVE_INFINITY)).toBe(1);
  });

  it("keeps a key that has no value yet and a key written at the left margin", () => {
    expect(collected("spring:\n  datasource:\n    url:\n").map((range) => [range.text, range.depth])).toEqual([
      ["spring", 0],
      ["datasource", 1],
      ["url", 2],
    ]);
    expect(collected("server:\nport: 1\n").map((range) => [range.text, range.depth])).toEqual([
      ["server", 0],
      ["port", 0],
    ]);
  });

  it("keeps a quoted key that spans a newline inside a flow mapping", () => {
    expect(collected('{ "multi\n  line": 1 }\n').map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ['"multi\n  line"', 0, 1],
    ]);
    expect(collected("{ 'multi\n  line': 1 }\n").map((range) => range.text)).toEqual(["'multi\n  line'"]);
  });

  it("does not turn a block multiline quote or a document that is only an unclosed quote into a key", () => {
    expect(collected('server:\n  "multi\n   line": 1\n').map((range) => range.text)).toEqual(["server"]);
    expect(collected('"server\nport: 1\n')).toEqual([]);
  });

  it("keeps an unclosed quoted key that the parser extends to the end of the document", () => {
    const source = '"server": localhost\n"port\nname: x\n';
    const tree = parseYaml(source);
    let errors = 0;
    tree.iterate({
      enter(node) {
        if (node.type.isError) errors++;
      },
    });
    expect(errors).toBeGreaterThan(0);
    expect(collected(source).map((range) => range.text)).toEqual(['"server"', '"port\nname: x\n']);
  });

  it("keeps a Key/Literal recovered beside an error node, including one whose text contains a newline", () => {
    const source = "server: [1, {port: 1}, 2\nname: ok\n";
    const tree = parseYaml(source);
    let errors = 0;
    tree.iterate({
      enter(node) {
        if (node.type.isError) errors++;
      },
    });
    expect(errors).toBeGreaterThan(0);
    expect(collected(source).map((range) => [range.text, range.depth, range.colorIndex])).toEqual([
      ["server", 0, 1],
      ["port", 1, 2],
      ["2\nname", 1, 2],
    ]);
    expect(collected("server: [1, 2\nport: 3\n").map((range) => [range.text, range.depth])).toEqual([
      ["server", 0],
      ["2\nport", 1],
    ]);
  });

  it("reads ancestors that start before the viewport and keeps a boundary key's full range", () => {
    const source = "spring:\n  datasource:\n    url: localhost\n";
    const url = source.indexOf("url");
    expect(collected(source, url, url + 3)).toEqual([{ text: "url", from: url, to: url + 3, depth: 2, colorIndex: 3 }]);
    const datasource = source.indexOf("datasource");
    const end = datasource + "datasource".length;
    expect(collected(source, datasource + 2, end)).toEqual([
      { text: "datasource", from: datasource, to: end, depth: 1, colorIndex: 2 },
    ]);
  });

  it("excludes a key that only touches the viewport boundary", () => {
    const source = "spring: test\nserver: test\n";
    const server = source.indexOf("server");
    expect(collected(source, 0, server).map((range) => range.text)).toEqual(["spring"]);
    expect(
      collected(source, source.indexOf("spring") + "spring".length, source.length).map((range) => range.text),
    ).toEqual(["server"]);
    expect(collected(source, server + "server".length, source.length)).toEqual([]);
  });

  it("returns no range for an empty tree, a key with no literal, or a key outside any mapping", () => {
    expect(yamlKeyRanges(Tree.empty)).toEqual([]);
    const key = NodeType.define({ id: 0, name: "Key" });
    const stream = NodeType.define({ id: 1, name: "Stream", top: true });
    const bare = new NodeSet([key, stream]);
    expect(yamlKeyRanges(Tree.build({ buffer: [0, 0, 4, 4, 1, 0, 4, 8], nodeSet: bare, topID: 1, length: 4 }))).toEqual(
      [],
    );
    const literal = NodeType.define({ id: 0, name: "Literal" });
    const keyed = NodeType.define({ id: 1, name: "Key" });
    const top = NodeType.define({ id: 2, name: "Stream", top: true });
    const orphan = Tree.build({
      buffer: [0, 0, 4, 4, 1, 0, 4, 8, 2, 0, 4, 12],
      nodeSet: new NodeSet([literal, keyed, top]),
      topID: 2,
      length: 4,
    });
    expect(yamlKeyRanges(orphan)).toEqual([]);
  });
});

function yamlEditor(doc: string, colors = DEFAULT_YAML_KEY_COLORS, extra: Extension = []) {
  return new EditorView({
    parent: document.body,
    state: completedSyntaxState(EditorState.create({ doc, extensions: [yamlSupport, rainbowYamlKeys(colors), extra] })),
  });
}

function painted(view: EditorView) {
  const found: Array<{ from: number; to: number; text: string; cls: string }> = [];
  rainbowYamlKeyDecorations(view)?.between(0, view.state.doc.length, (from, to, value) => {
    found.push({ from, to, text: view.state.sliceDoc(from, to), cls: String(value.spec.class) });
  });
  return found;
}

describe("rainbow YAML key decorations", () => {
  it("decorates a root key and leaves its value and colon alone", () => {
    const doc = "spring: test\nserver: test\n";
    const view = yamlEditor(doc);
    try {
      expect(painted(view)).toEqual([
        { from: 0, to: 6, text: "spring", cls: "cm-rainbow-yaml-key-1" },
        { from: 13, to: 19, text: "server", cls: "cm-rainbow-yaml-key-1" },
      ]);
    } finally {
      view.destroy();
    }
  });

  it("gives nested keys different classes and siblings the same class", () => {
    const doc = "spring:\n  datasource:\n    url: localhost\n    username: admin\n";
    const view = yamlEditor(doc);
    try {
      expect(painted(view).map((mark) => [mark.text, mark.cls])).toEqual([
        ["spring", "cm-rainbow-yaml-key-1"],
        ["datasource", "cm-rainbow-yaml-key-2"],
        ["url", "cm-rainbow-yaml-key-3"],
        ["username", "cm-rainbow-yaml-key-3"],
      ]);
    } finally {
      view.destroy();
    }
  });

  it("cycles decoration classes for palettes 2, 3, 4 and 5", () => {
    const doc = "a:\n  b:\n    c:\n      d:\n        e:\n          f:\n            g:\n              h: 1\n";
    const classes = (colors: number) => {
      const view = yamlEditor(doc, colors);
      try {
        return painted(view).map((mark) => mark.cls);
      } finally {
        view.destroy();
      }
    };
    const level = (n: number) => `cm-rainbow-yaml-key-${n}`;
    expect(classes(2)).toEqual([1, 2, 1, 2, 1, 2, 1, 2].map(level));
    expect(classes(3)).toEqual([1, 2, 3, 1, 2, 3, 1, 2].map(level));
    expect(classes(4)).toEqual([1, 2, 3, 4, 1, 2, 3, 4].map(level));
    expect(classes(5)).toEqual([1, 2, 3, 4, 5, 1, 2, 3].map(level));
    expect(classes(9)).toEqual(classes(5));
    expect(classes(1)).toEqual(classes(2));
  });

  it("decorates a flow mapping, a sequence of mappings and each YAML document from its own root", () => {
    const flow = yamlEditor("server: {host: localhost, config: {port: 8080}}\n");
    const sequence = yamlEditor("services:\n  - name: api\n    port: 8080\n  - name: worker\n    port: 8081\n");
    const docs = yamlEditor("---\nspring:\n  name: first\n---\nserver:\n  name: second\n");
    try {
      expect(painted(flow).map((mark) => [mark.text, mark.cls])).toEqual([
        ["server", "cm-rainbow-yaml-key-1"],
        ["host", "cm-rainbow-yaml-key-2"],
        ["config", "cm-rainbow-yaml-key-2"],
        ["port", "cm-rainbow-yaml-key-3"],
      ]);
      expect(painted(sequence).map((mark) => [mark.text, mark.cls])).toEqual([
        ["services", "cm-rainbow-yaml-key-1"],
        ["name", "cm-rainbow-yaml-key-2"],
        ["port", "cm-rainbow-yaml-key-2"],
        ["name", "cm-rainbow-yaml-key-2"],
        ["port", "cm-rainbow-yaml-key-2"],
      ]);
      expect(painted(docs).map((mark) => [mark.text, mark.cls])).toEqual([
        ["spring", "cm-rainbow-yaml-key-1"],
        ["name", "cm-rainbow-yaml-key-2"],
        ["server", "cm-rainbow-yaml-key-1"],
        ["name", "cm-rainbow-yaml-key-2"],
      ]);
    } finally {
      flow.destroy();
      sequence.destroy();
      docs.destroy();
    }
  });

  it("decorates quoted and explicit keys without the colon, question mark, value or comment", () => {
    const quoted = yamlEditor("\"server-name\": localhost\n'server-port': 8080\n");
    const explicit = yamlEditor("? explicit\n: value\n");
    const notes = yamlEditor("# fakeKey: fakeValue\nserver:\n  port: 8080 # comment\n");
    const quotedKey = yamlEditor('{ "multi\n  line": 1 }\n');
    const open = yamlEditor("spring:\n  datasource:\n    url:\n");
    try {
      expect(painted(quoted).map((mark) => mark.text)).toEqual(['"server-name"', "'server-port'"]);
      expect(quoted.state.sliceDoc(painted(quoted)[0]!.to, painted(quoted)[0]!.to + 1)).toBe(":");
      const [key] = painted(explicit);
      expect(key).toMatchObject({ text: "explicit", cls: "cm-rainbow-yaml-key-1" });
      expect(explicit.state.sliceDoc(0, key!.from)).toBe("? ");
      expect(painted(notes).map((mark) => mark.text)).toEqual(["server", "port"]);
      expect(painted(quotedKey).map((mark) => [mark.text, mark.cls])).toEqual([
        ['"multi\n  line"', "cm-rainbow-yaml-key-1"],
      ]);
      expect(painted(open).map((mark) => [mark.text, mark.cls])).toEqual([
        ["spring", "cm-rainbow-yaml-key-1"],
        ["datasource", "cm-rainbow-yaml-key-2"],
        ["url", "cm-rainbow-yaml-key-3"],
      ]);
    } finally {
      quoted.destroy();
      explicit.destroy();
      notes.destroy();
      quotedKey.destroy();
      open.destroy();
    }
  });

  it("paints nothing in an empty document", () => {
    const view = yamlEditor("");
    try {
      expect(painted(view)).toEqual([]);
      expect(view.contentDOM.querySelector("[class*=cm-rainbow-yaml-key]")).toBeNull();
    } finally {
      view.destroy();
    }
  });

  it("decorates the parsed visible slice and leaves keys outside that slice alone", () => {
    const doc = ["root:", ...Array.from({ length: 400 }, (_, i) => `  k${i}: ${i}`)].join("\n");
    const state = EditorState.create({ doc, extensions: [yamlSupport, rainbowYamlKeys()] });
    const partial = syntaxTree(state);
    const tail = doc.indexOf("k399");
    expect(partial.length).toBeLessThan(doc.length);
    const early = yamlKeyRanges(partial, 0, partial.length);
    expect(state.sliceDoc(early[0]!.from, early[0]!.to)).toBe("root");
    expect(early.every((key) => key.to <= partial.length)).toBe(true);
    expect(early.some((key) => key.from === tail)).toBe(false);
    const view = new EditorView({ state, parent: document.body });
    try {
      const overlaps = (mark: { from: number; to: number }) =>
        view.visibleRanges.some((range) => mark.from < range.to && mark.to > range.from);
      expect(painted(view).length).toBeGreaterThan(0);
      expect(painted(view).every((mark) => overlaps(mark) && mark.from < syntaxTree(view.state).length)).toBe(true);
      ensureSyntaxTree(view.state, doc.length, 5000);
      view.dispatch({});
      expect(syntaxTree(view.state).length).toBe(doc.length);
      expect(view.visibleRanges.every((range) => tail >= range.to)).toBe(true);
      expect(painted(view).some((mark) => mark.from === tail)).toBe(false);
      expect(painted(view).some((mark) => mark.text === "root")).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it("keeps one full range when a fold cuts through a key and hides keys inside the fold", () => {
    const doc = "spring:\n  datasource:\n    url: localhost\nserver:\n  port: 8080\n";
    const view = yamlEditor(doc, DEFAULT_YAML_KEY_COLORS, codeFolding());
    try {
      const datasource = doc.indexOf("datasource");
      view.dispatch({ effects: foldEffect.of({ from: datasource + 4, to: doc.indexOf("server:") }) });
      expect(view.visibleRanges.length).toBe(2);
      const marks = painted(view);
      expect(marks.map((mark) => mark.text)).toEqual(["spring", "datasource", "server", "port"]);
      expect(marks.filter((mark) => mark.text === "datasource")).toEqual([
        { from: datasource, to: datasource + "datasource".length, text: "datasource", cls: "cm-rainbow-yaml-key-2" },
      ]);
      expect(rainbowYamlKeyDecorations(view)).not.toBeNull();
    } finally {
      view.destroy();
    }
  });

  it("rebuilds after an edit and a syntax tree publish, and not after a selection change", () => {
    const view = yamlEditor("spring: 1\n");
    try {
      const before = rainbowYamlKeyDecorations(view);
      view.dispatch({ selection: { anchor: 1 } });
      expect(rainbowYamlKeyDecorations(view)).toBe(before);
      view.dispatch({ changes: { from: 0, to: 6, insert: "server" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5000);
      view.dispatch({});
      expect(painted(view)).toEqual([{ from: 0, to: 6, text: "server", cls: "cm-rainbow-yaml-key-1" }]);
      expect(rainbowYamlKeyDecorations(view)).not.toBe(before);
    } finally {
      view.destroy();
    }
  });

  it("picks up a syntax tree when the YAML language is added", () => {
    const language = new Compartment();
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "spring: 1\n",
        extensions: [language.of([]), rainbowYamlKeys()],
      }),
    });
    try {
      expect(painted(view)).toEqual([]);
      view.dispatch({ effects: language.reconfigure(yamlSupport) });
      ensureSyntaxTree(view.state, view.state.doc.length, 5000);
      view.dispatch({});
      expect(painted(view)).toEqual([{ from: 0, to: 6, text: "spring", cls: "cm-rainbow-yaml-key-1" }]);
    } finally {
      view.destroy();
    }
  });

  it("recolors when the extension is reconfigured and removes the marks when it is removed", () => {
    const slot = new Compartment();
    const doc = "a:\n  b:\n    c: 1\n";
    const view = new EditorView({
      parent: document.body,
      state: completedSyntaxState(EditorState.create({ doc, extensions: [yamlSupport, slot.of(rainbowYamlKeys(5))] })),
    });
    try {
      expect(painted(view).map((mark) => mark.cls)).toEqual([
        "cm-rainbow-yaml-key-1",
        "cm-rainbow-yaml-key-2",
        "cm-rainbow-yaml-key-3",
      ]);
      view.dispatch({ effects: slot.reconfigure(rainbowYamlKeys(2)) });
      expect(painted(view).map((mark) => mark.cls)).toEqual([
        "cm-rainbow-yaml-key-1",
        "cm-rainbow-yaml-key-2",
        "cm-rainbow-yaml-key-1",
      ]);
      view.dispatch({ effects: slot.reconfigure([]) });
      expect(rainbowYamlKeyDecorations(view)).toBeNull();
      expect(view.contentDOM.querySelector("[class*=cm-rainbow-yaml-key]")).toBeNull();
    } finally {
      view.destroy();
    }
  });

  it("nests the key class inside the YAML keyword highlight", () => {
    const view = yamlEditor("spring: test\n", DEFAULT_YAML_KEY_COLORS, syntaxHighlighting(openideaHighlightStyle));
    try {
      const key = view.contentDOM.querySelector(".cm-rainbow-yaml-key-1");
      expect(key?.textContent).toBe("spring");
      const keyword = highlightingFor(view.state, [t.keyword]);
      expect(keyword).toBeTruthy();
      expect(key?.closest(`.${keyword}`)).not.toBeNull();
      expect(view.contentDOM.textContent).toContain("test");
      expect(key?.textContent).not.toContain("test");
    } finally {
      view.destroy();
    }
  });

  it("keeps rainbow brackets on the braces around a colored YAML key", () => {
    const view = yamlEditor("server: {port: 1}\n", DEFAULT_YAML_KEY_COLORS, rainbowBrackets());
    try {
      expect(painted(view).map((mark) => [mark.text, mark.cls])).toEqual([
        ["server", "cm-rainbow-yaml-key-1"],
        ["port", "cm-rainbow-yaml-key-2"],
      ]);
      expect([...view.contentDOM.querySelectorAll("[class*=cm-rainbow-bracket]")].map((el) => el.textContent)).toEqual([
        "{",
        "}",
      ]);
    } finally {
      view.destroy();
    }
  });
});

/** The sticky-line render: the same tree, palette and classes, for one source line. */
function stickyLine(view: EditorView, lineNo: number) {
  const line = view.state.doc.line(lineNo);
  const el = document.createElement("span");
  renderLineContent(view.state, lineNo, el, [], undefined, rainbowYamlKeyMarks(view, line.from, line.to));
  return el;
}

const keyClasses = (el: ParentNode) =>
  [...el.querySelectorAll("[class*=cm-rainbow-yaml-key]")].map((node) => ({
    text: node.textContent,
    cls: [...node.classList].find((name) => name.startsWith("cm-rainbow-yaml-key")),
  }));

describe("rainbow YAML key theme and sticky lines", () => {
  it("maps each key class onto the existing rainbow token", () => {
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ extensions: [openideaTheme] }),
    });
    try {
      const css = [...view.dom.ownerDocument.querySelectorAll("style")]
        .map((style) => style.textContent ?? "")
        .join("\n");
      for (let index = 1; index <= 5; index++) {
        expect(css).toContain(`.cm-rainbow-yaml-key-${index}`);
        expect(css).toContain(`var(--syn-rainbow-${index})`);
      }
      expect(css).toContain(".cm-rainbow-bracket-1");
      expect(css).toContain("var(--syn-bracket-1)");
      expect(css).not.toContain(".cm-rainbow-yaml-key-1 *");
      expect(css).not.toContain("--syn-rainbow-1-bold");
      expect(css).not.toContain("--syn-rainbow-1-italic");
    } finally {
      view.destroy();
    }
  });

  it("paints a sticky header with the same class as the editor, including a key outside the viewport", () => {
    const nested = "spring:\n  datasource:\n    url: localhost\n";
    const doc = `${nested}${"pad: 1\n".repeat(400)}tail: 1\n`;
    const view = yamlEditor(doc);
    try {
      const header = stickyLine(view, 1);
      const nestedHeader = stickyLine(view, 2);
      expect(keyClasses(header)).toEqual([{ text: "spring", cls: "cm-rainbow-yaml-key-1" }]);
      expect(keyClasses(nestedHeader)).toEqual([{ text: "datasource", cls: "cm-rainbow-yaml-key-2" }]);
      expect(header.querySelector(".cm-rainbow-yaml-key-1")?.parentElement?.className).toMatch(/\S/);
      expect(header.textContent).toContain(":");
      expect(header.querySelector(".cm-rainbow-yaml-key-1")?.textContent).toBe("spring");
      const tail = doc.indexOf("\ntail:");
      expect(painted(view).some((mark) => mark.from === tail + 1)).toBe(false);
      expect(rainbowYamlKeyMarks(view, tail + 1, tail + 5)).toEqual([
        { from: tail + 1, to: tail + 5, cls: "cm-rainbow-yaml-key-1" },
      ]);
      const url = doc.indexOf("url");
      expect(rainbowYamlKeyMarks(view, url, url + 3)).toEqual([
        { from: url, to: url + 3, cls: "cm-rainbow-yaml-key-3" },
      ]);
    } finally {
      view.destroy();
    }
  });

  it("keeps sticky classes in step with palettes 2 through 5 and drops them when the extension goes away", () => {
    const doc = "a:\n  b:\n    c:\n      d:\n        e:\n          f:\n            g:\n              h: 1\n";
    const slot = new Compartment();
    const view = new EditorView({
      parent: document.body,
      state: completedSyntaxState(EditorState.create({ doc, extensions: [yamlSupport, slot.of(rainbowYamlKeys(5))] })),
    });
    try {
      const lineOf = (name: string) => view.state.doc.lineAt(doc.indexOf(`${name}:`)).number;
      const cls = (colors: number, name: string) => {
        if (colors !== rainbowYamlKeyColors(view)) return [];
        return keyClasses(stickyLine(view, lineOf(name))).map((mark) => mark.cls);
      };
      expect(cls(5, "a")).toEqual(["cm-rainbow-yaml-key-1"]);
      expect(cls(5, "h")).toEqual(["cm-rainbow-yaml-key-3"]);
      view.dispatch({ effects: slot.reconfigure(rainbowYamlKeys(2)) });
      expect(rainbowYamlKeyColors(view)).toBe(2);
      expect(keyClasses(stickyLine(view, lineOf("h"))).map((mark) => mark.cls)).toEqual(["cm-rainbow-yaml-key-2"]);
      view.dispatch({ effects: slot.reconfigure(rainbowYamlKeys(3)) });
      expect(keyClasses(stickyLine(view, lineOf("d"))).map((mark) => mark.cls)).toEqual(["cm-rainbow-yaml-key-1"]);
      view.dispatch({ effects: slot.reconfigure(rainbowYamlKeys(4)) });
      expect(keyClasses(stickyLine(view, lineOf("e"))).map((mark) => mark.cls)).toEqual(["cm-rainbow-yaml-key-1"]);
      view.dispatch({ effects: slot.reconfigure([]) });
      expect(rainbowYamlKeyColors(view)).toBeNull();
      expect(rainbowYamlKeyMarks(view, 0, view.state.doc.length)).toEqual([]);
      expect(keyClasses(stickyLine(view, 1))).toEqual([]);
    } finally {
      view.destroy();
    }
  });

  it("adds no rainbow key class when the extension was never installed or the document is not YAML", () => {
    const plain = new EditorView({
      parent: document.body,
      state: completedSyntaxState(EditorState.create({ doc: "spring: 1\n", extensions: [yamlSupport] })),
    });
    const script = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "function a() {\n  return 1;\n}\n",
        extensions: [javascript(), rainbowYamlKeys()],
      }),
    });
    try {
      expect(rainbowYamlKeyColors(plain)).toBeNull();
      expect(rainbowYamlKeyMarks(plain, 0, plain.state.doc.length)).toEqual([]);
      expect(keyClasses(stickyLine(plain, 1))).toEqual([]);
      expect(rainbowYamlKeyMarks(script, 0, script.state.doc.length)).toEqual([]);
      const el = document.createElement("span");
      renderLineContent(script.state, 1, el);
      expect(el.querySelector("[class*=cm-rainbow-yaml-key]")).toBeNull();
      expect(el.textContent).toBe("function a() {");
    } finally {
      plain.destroy();
      script.destroy();
    }
  });

  it("colors quoted, explicit and per-document keys on the sticky line", () => {
    const quoted = yamlEditor("\"server-name\": localhost\n'server-port': 8080\n");
    const explicit = yamlEditor("? explicit\n: value\n");
    const docs = yamlEditor("---\nspring:\n  name: first\n---\nserver:\n  name: second\n");
    try {
      expect(keyClasses(stickyLine(quoted, 1))).toEqual([{ text: '"server-name"', cls: "cm-rainbow-yaml-key-1" }]);
      expect(keyClasses(stickyLine(quoted, 2))).toEqual([{ text: "'server-port'", cls: "cm-rainbow-yaml-key-1" }]);
      const explicitLine = stickyLine(explicit, 1);
      expect(keyClasses(explicitLine)).toEqual([{ text: "explicit", cls: "cm-rainbow-yaml-key-1" }]);
      expect(explicitLine.textContent?.startsWith("? ")).toBe(true);
      expect(keyClasses(stickyLine(docs, 2))).toEqual([{ text: "spring", cls: "cm-rainbow-yaml-key-1" }]);
      expect(keyClasses(stickyLine(docs, 3))).toEqual([{ text: "name", cls: "cm-rainbow-yaml-key-2" }]);
      expect(keyClasses(stickyLine(docs, 5))).toEqual([{ text: "server", cls: "cm-rainbow-yaml-key-1" }]);
      expect(keyClasses(stickyLine(docs, 6))).toEqual([{ text: "name", cls: "cm-rainbow-yaml-key-2" }]);
    } finally {
      quoted.destroy();
      explicit.destroy();
      docs.destroy();
    }
  });

  it("keeps a sticky key's class across a fold and an unfold", () => {
    const doc = "spring:\n  datasource:\n    url: localhost\nserver:\n  port: 8080\n";
    const view = yamlEditor(doc, DEFAULT_YAML_KEY_COLORS, codeFolding());
    try {
      const spring = () => rainbowYamlKeyMarks(view, 0, "spring".length);
      const before = spring();
      expect(before).toEqual([{ from: 0, to: 6, cls: "cm-rainbow-yaml-key-1" }]);
      const range = { from: doc.indexOf("datasource") + 4, to: doc.indexOf("server:") };
      view.dispatch({ effects: foldEffect.of(range) });
      expect(spring()).toEqual(before);
      view.dispatch({ effects: unfoldEffect.of(range) });
      expect(spring()).toEqual(before);
      expect(keyClasses(stickyLine(view, 2))).toEqual([{ text: "datasource", cls: "cm-rainbow-yaml-key-2" }]);
    } finally {
      view.destroy();
    }
  });
});

/** Settings object the way `heavyExtension` receives one editor group. */
function yamlSettings(patch: Record<string, unknown> = {}): EditorSettings {
  return { rainbowYamlKeys: true, rainbowYamlKeyColors: 5, ...patch } as unknown as EditorSettings;
}

function configured(doc: string, settings: EditorSettings, language = "yaml", extra: Extension = []) {
  return new EditorView({
    parent: document.body,
    state: completedSyntaxState(
      EditorState.create({
        doc,
        extensions: [
          language === "javascript" ? javascript() : yamlSupport,
          heavyExtension(doc.length, settings, null, language),
          extra,
        ],
      }),
    ),
  });
}

describe("rainbow YAML key settings", () => {
  const doc = "a:\n  b:\n    c: 1\n";

  it("installs nothing while the setting is off, the language is not yaml, or the document is heavy", () => {
    const off = configured(doc, yamlSettings({ rainbowYamlKeys: false }));
    const markdown = configured(doc, yamlSettings(), "markdown");
    const helm = configured(doc, yamlSettings(), "helm-template");
    const script = configured("function a() {\n  return 1;\n}\n", yamlSettings(), "javascript");
    const heavy = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [heavyExtension(HEAVY_LIMIT + 1, yamlSettings(), null, "yaml")],
      }),
    });
    try {
      for (const view of [off, markdown, helm, script, heavy]) {
        expect(rainbowYamlKeyColors(view)).toBeNull();
        expect(rainbowYamlKeyDecorations(view)).toBeNull();
        expect(rainbowYamlKeyMarks(view, 0, view.state.doc.length)).toEqual([]);
        expect(view.contentDOM.querySelector("[class*=cm-rainbow-yaml-key]")).toBeNull();
      }
      expect(heavyExtension(HEAVY_LIMIT + 1, yamlSettings({ rainbowBrackets: true }), null, "yaml")).toEqual([]);
    } finally {
      for (const view of [off, markdown, helm, script, heavy]) view.destroy();
    }
  });

  it("installs for the yaml language id and follows palette, toggle and language changes", () => {
    const heavy = new Compartment();
    const settings = yamlSettings();
    const view = new EditorView({
      parent: document.body,
      state: completedSyntaxState(
        EditorState.create({
          doc,
          extensions: [yamlSupport, heavy.of(heavyExtension(doc.length, settings, null, "yaml"))],
        }),
      ),
    });
    const again = configured(doc, settings);
    try {
      expect(rainbowYamlKeyColors(view)).toBe(5);
      expect(painted(view).map((mark) => [mark.text, mark.cls])).toEqual([
        ["a", "cm-rainbow-yaml-key-1"],
        ["b", "cm-rainbow-yaml-key-2"],
        ["c", "cm-rainbow-yaml-key-3"],
      ]);
      expect(keyClasses(stickyLine(view, 3))).toEqual([{ text: "c", cls: "cm-rainbow-yaml-key-3" }]);
      expect(painted(again).map((mark) => mark.cls)).toEqual([
        "cm-rainbow-yaml-key-1",
        "cm-rainbow-yaml-key-2",
        "cm-rainbow-yaml-key-3",
      ]);

      view.dispatch({
        effects: heavy.reconfigure(heavyExtension(doc.length, yamlSettings({ rainbowYamlKeyColors: 2 }), null, "yaml")),
      });
      expect(rainbowYamlKeyColors(view)).toBe(2);
      expect(painted(view).map((mark) => mark.cls)).toEqual([
        "cm-rainbow-yaml-key-1",
        "cm-rainbow-yaml-key-2",
        "cm-rainbow-yaml-key-1",
      ]);
      expect(keyClasses(stickyLine(view, 3))).toEqual([{ text: "c", cls: "cm-rainbow-yaml-key-1" }]);

      view.dispatch({
        effects: heavy.reconfigure(heavyExtension(doc.length, yamlSettings({ rainbowYamlKeys: false }), null, "yaml")),
      });
      expect(rainbowYamlKeyColors(view)).toBeNull();
      expect(painted(view)).toEqual([]);
      expect(rainbowYamlKeyMarks(view, 0, view.state.doc.length)).toEqual([]);
      expect(view.contentDOM.querySelector("[class*=cm-rainbow-yaml-key]")).toBeNull();

      view.dispatch({
        effects: heavy.reconfigure(heavyExtension(doc.length, settings, null, "javascript")),
      });
      expect(rainbowYamlKeyColors(view)).toBeNull();
      expect(view.contentDOM.querySelector("[class*=cm-rainbow-yaml-key]")).toBeNull();
    } finally {
      view.destroy();
      again.destroy();
    }
  });

  it("keeps rainbow brackets when YAML keys are toggled", () => {
    const heavy = new Compartment();
    const both = yamlSettings({ rainbowBrackets: true });
    const source = "server: {port: 1}\n";
    const view = new EditorView({
      parent: document.body,
      state: completedSyntaxState(
        EditorState.create({
          doc: source,
          extensions: [yamlSupport, heavy.of(heavyExtension(source.length, both, null, "yaml"))],
        }),
      ),
    });
    const brackets = () =>
      [...view.contentDOM.querySelectorAll("[class*=cm-rainbow-bracket]")].map((el) => el.textContent);
    try {
      expect(painted(view).map((mark) => mark.text)).toEqual(["server", "port"]);
      expect(brackets()).toEqual(["{", "}"]);
      view.dispatch({
        effects: heavy.reconfigure(
          heavyExtension(source.length, yamlSettings({ rainbowYamlKeys: false, rainbowBrackets: true }), null, "yaml"),
        ),
      });
      expect(painted(view)).toEqual([]);
      expect(brackets()).toEqual(["{", "}"]);
      view.dispatch({
        effects: heavy.reconfigure(
          heavyExtension(source.length, yamlSettings({ rainbowBrackets: false }), null, "yaml"),
        ),
      });
      expect(painted(view).map((mark) => mark.text)).toEqual(["server", "port"]);
      expect(brackets()).toEqual([]);
    } finally {
      view.destroy();
    }
  });
});
