/**
 * Inspections of `.editorconfig`: values the IDE does not read, properties a later line of the
 * same section or a section for the same files overrides, properties that repeat the value of an earlier
 * section, `root` inside a section, sections with the same file pattern, and patterns with stray spaces, needless
 * braces or alternatives that add no files. Lines are read as `ide-workspace::editorconfig` reads them.
 */
import type { ChangeSpec, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  EDITORCONFIG_DUPLICATE_PROPERTY_PRODUCER,
  EDITORCONFIG_DUPLICATE_SECTION_PRODUCER,
  EDITORCONFIG_INVALID_VALUE_PRODUCER,
  EDITORCONFIG_MISPLACED_ROOT_PRODUCER,
  EDITORCONFIG_OVERRIDDEN_PROPERTY_PRODUCER,
  EDITORCONFIG_REDUNDANT_ALTERNATIVE_PRODUCER,
  EDITORCONFIG_REDUNDANT_PROPERTY_PRODUCER,
  EDITORCONFIG_SPACE_IN_PATTERN_PRODUCER,
  EDITORCONFIG_UNNECESSARY_BRACES_PRODUCER,
  inspectionProfile,
  producerInspectionId,
} from "@/platform/inspections";
import { basename } from "@/platform/project";
import { FLAG, PROPERTIES } from "./completion";
import {
  braceGroups,
  covers,
  disjoint,
  parsePattern,
  patternTokens,
  redundantAlternatives,
  type BraceGroup,
} from "./patterns";

const DELAY_MS = 300;
const PRODUCERS = [
  EDITORCONFIG_INVALID_VALUE_PRODUCER,
  EDITORCONFIG_DUPLICATE_PROPERTY_PRODUCER,
  EDITORCONFIG_MISPLACED_ROOT_PRODUCER,
  EDITORCONFIG_DUPLICATE_SECTION_PRODUCER,
  EDITORCONFIG_SPACE_IN_PATTERN_PRODUCER,
  EDITORCONFIG_OVERRIDDEN_PROPERTY_PRODUCER,
  EDITORCONFIG_REDUNDANT_PROPERTY_PRODUCER,
  EDITORCONFIG_UNNECESSARY_BRACES_PRODUCER,
  EDITORCONFIG_REDUNDANT_ALTERNATIVE_PRODUCER,
];

interface Property {
  /** 1-based line. */
  line: number;
  /** Lower-cased. */
  key: string;
  name: string;
  value: string;
  from: number;
  valueFrom: number;
  /** Ends of the name and of the value. */
  nameTo: number;
  to: number;
}

interface Block {
  /** 1-based line of the header; 0 above the first section. */
  line: number;
  /** The file pattern; null above the first section and for a header the IDE can't read. */
  pattern: string | null;
  properties: Property[];
}

export interface Problem {
  producer: string;
  message: string;
  from: number;
  to: number;
  line: number;
  fix?: "remove" | "moveToTop" | "merge" | "removeSpaces" | "removeBraces" | "removeAlternative";
  /** The edit of the fixes that change more than a line. */
  changes?: ChangeSpec;
  /** The name `removeBraces` keeps or `removeAlternative` takes out: a pattern can have several of them. */
  name?: string;
}

/** `root` above the first section, where nothing else is read, then the properties of each section. */
function blocks(doc: Text): Block[] {
  const out: Block[] = [{ line: 0, pattern: null, properties: [] }];
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    const text = line.text.trim();
    if (!text || /^[#;]/.test(text)) continue;
    // A header the IDE can't read (`[*.py] # Python`) still parts what was meant as two sections.
    if (text.startsWith("[")) {
      const pattern = text.length > 1 && text.endsWith("]") ? samePattern(text.slice(1, -1)) : null;
      out.push({ line: n, pattern, properties: [] });
      continue;
    }
    const separator = text.search(/[=:]/);
    if (separator < 0) continue;
    const name = text.slice(0, separator).trim();
    const value = text.slice(separator + 1).trim();
    if (!name || (out.length === 1 && name.toLowerCase() !== "root")) continue;
    const from = line.from + line.text.indexOf(text);
    const to = from + text.length;
    out.at(-1)!.properties.push({
      line: n,
      key: name.toLowerCase(),
      name,
      value,
      from,
      nameTo: from + name.length,
      valueFrom: to - value.length,
      to,
    });
  }
  return out;
}

/** The pattern with the alternatives of each `{js,ts}` in one order: `{ts,js}` matches the same files. */
function samePattern(pattern: string): string {
  if (/[\\[]/.test(pattern)) return pattern;
  return pattern.replace(/\{([^{}]*)\}/g, (_, names: string) => `{${names.split(",").sort().join(",")}}`);
}

const isBlank = (doc: Text, n: number) => !doc.line(n).text.trim();
const isComment = (doc: Text, n: number) => /^\s*[#;]/.test(doc.line(n).text);

/**
 * The lines that go with a section: the comment right above its header, except one the file starts
 * with, and everything down to its last property and the comment right below that one. Other comments
 * before the next header stay where they are.
 */
function sectionLines(doc: Text, header: number): { first: number; last: number } {
  let first = header;
  while (first > 1 && isComment(doc, first - 1)) first--;
  if (first === 1) first = header;
  let last = header;
  let end = header + 1;
  for (; end <= doc.lines && !doc.line(end).text.trimStart().startsWith("["); end++)
    if (!isBlank(doc, end) && !isComment(doc, end)) last = end;
  let comment = last;
  while (comment + 1 < end && isComment(doc, comment + 1)) comment++;
  // A comment that touches the next header belongs to that one.
  if (comment + 1 < end || end > doc.lines) last = comment;
  return { first, last };
}

/** Takes the lines out, with the blank lines on one side so that those on the other still part what is left. */
function linesRemoval(doc: Text, first: number, last: number): { from: number; to: number } {
  let next = last + 1;
  while (next <= doc.lines && isBlank(doc, next)) next++;
  if (next <= doc.lines && first > 1 && !isBlank(doc, first - 1)) next = last + 1;
  if (next <= doc.lines) return { from: doc.line(first).from, to: doc.line(next).from };
  let previous = first - 1;
  while (previous > 0 && isBlank(doc, previous)) previous--;
  return { from: previous ? doc.line(previous).to : 0, to: doc.line(last).to };
}

/**
 * Joins two sections with the same pattern in the place of the first one, or of the second when the
 * sections between them set something the second one overrides. Undefined when neither place keeps
 * the values files end with.
 */
function mergeSections(doc: Text, all: Block[], first: number, second: number): ChangeSpec | undefined {
  // The IDE reads what follows a header it can't read as part of the section above it.
  if (all.some((b) => b.line && b.pattern === null)) return undefined;
  const upper = all[first]!;
  const lower = all[second]!;
  const between = new Set(all.slice(first + 1, second).flatMap((b) => b.properties.map((p) => p.key)));
  const lowerKeys = new Set(lower.properties.map((p) => p.key));
  const a = sectionLines(doc, upper.line);
  const b = sectionLines(doc, lower.line);
  const lines = (from: number, to: number) => doc.sliceString(doc.line(from).from, doc.line(to).to);
  if (![...lowerKeys].some((key) => between.has(key))) {
    const comment = b.first < lower.line ? `\n${lines(b.first, lower.line - 1)}` : "";
    const body = b.last > lower.line ? `\n${lines(lower.line + 1, b.last)}` : "";
    // A comment at the end must not touch the next header, or it would belong to that one.
    const next = a.last + 1 === b.first ? b.last + 1 : a.last + 1;
    const touches = next <= doc.lines && !isBlank(doc, next) && /\n\s*[#;].*$/.test(comment + body);
    const insert = comment + body + (touches ? "\n" : "");
    return [{ from: doc.line(a.last).to, insert }, linesRemoval(doc, b.first, b.last)];
  }
  if (upper.properties.some(({ key }) => between.has(key) && !lowerKeys.has(key))) return undefined;
  // The comment the file starts with may be about this section: it can neither move nor stay.
  if (a.first > 1 && isComment(doc, a.first - 1)) return undefined;
  const header = doc.line(lower.line);
  return [
    linesRemoval(doc, a.first, a.last),
    { from: doc.line(b.first).from, insert: `${lines(a.first, a.last)}\n` },
    { from: header.from, to: header.to + 1 },
  ];
}

function duplicateSections(doc: Text, all: Block[]): Problem[] {
  const same = new Map<string, number[]>();
  all.forEach(({ pattern }, i) => {
    if (pattern !== null) same.set(pattern, [...(same.get(pattern) ?? []), i]);
  });
  return [...same.values()].flatMap((indexes) =>
    indexes.length < 2
      ? []
      : indexes.map((index, i) => {
          const first = indexes[Math.max(i - 1, 0)]!;
          const second = indexes[Math.max(i, 1)]!;
          const { line } = all[index]!;
          const otherLine = all[i ? first : second]!.line;
          const { from, text } = doc.line(line);
          const changes = mergeSections(doc, all, first, second);
          return {
            producer: EDITORCONFIG_DUPLICATE_SECTION_PRODUCER,
            message: tx`The section on line ${otherLine} has the same file pattern`,
            from: from + text.indexOf("["),
            to: from + text.trimEnd().length,
            line,
            fix: changes && "merge",
            changes,
          };
        }),
  );
}

/**
 * The spaces around the alternatives of `{js, ts}`, as offsets in the pattern. A space inside a name
 * (`{My File.txt,b}`), an escaped one and an alternative not typed yet (`{js, }`) are left out.
 */
function straySpaces(pattern: string): { from: number; to: number }[] {
  const tokens = patternTokens(pattern);
  const out: { from: number; to: number }[] = [];
  const groups: { spaces: typeof out; list: boolean }[] = [];
  for (const [i, { 0: token, index }] of tokens.entries()) {
    // The IDE does not read a pattern with an unclosed class, nothing to escape or a brace too many.
    if (token === "[" || token === "\\" || (token === "}" && !groups.length)) return [];
    if (token === "{") groups.push({ spaces: [], list: false });
    const group = groups.at(-1);
    if (!group) continue;
    if (token === ",") group.list = true;
    else if (token === "}") {
      // Without a comma the braces are not a list.
      if (group.list) out.push(...group.spaces);
      groups.pop();
    } else if (!token.trim()) {
      const first = /^[{,]$/.test(tokens[i - 1]![0]);
      const last = /^[,}]$/.test(tokens[i + 1]?.[0] ?? "");
      if (first !== last) group.spaces.push({ from: index, to: index + token.length });
    }
  }
  return groups.length ? [] : out;
}

function spacesInPatterns(doc: Text, all: Block[]): Problem[] {
  return all.flatMap(({ line, pattern }) => {
    if (pattern === null) return [];
    const { from: start, text } = doc.line(line);
    const from = start + text.indexOf("[");
    const to = start + text.trimEnd().length;
    const spaces = straySpaces(doc.sliceString(from + 1, to - 1));
    if (!spaces.length) return [];
    return {
      producer: EDITORCONFIG_SPACE_IN_PATTERN_PRODUCER,
      message: tx("The spaces between the alternatives are read as part of the file names"),
      from,
      to,
      line,
      fix: "removeSpaces",
      changes: spaces.map((s) => ({ from: from + 1 + s.from, to: from + 1 + s.to })),
    };
  });
}

/** Braces with one name in them, and alternatives that match no file the others don't. */
function needlessAlternatives(doc: Text, all: Block[]): Problem[] {
  return all.flatMap(({ line, pattern: known }) => {
    if (known === null) return [];
    const { from: start, text } = doc.line(line);
    const from = start + text.indexOf("[") + 1;
    const pattern = doc.sliceString(from, start + text.trimEnd().length - 1);
    // The IDE expands a range within other braces or not depending on the braces before it.
    if (/\{[^}]*\{/.test(pattern) && pattern.includes("..")) return [];
    return braceGroups(pattern).flatMap((group): Problem[] => {
      const names = group.alternatives.map((a) => pattern.slice(a.from, a.to));
      if (names.length === 1) {
        // `{}` is still being typed, `{1..3}` is a range.
        if (!names[0]!.trim() || names[0]!.includes("..")) return [];
        const changes = withoutBraces(pattern, group, names[0]!, from);
        return [
          {
            producer: EDITORCONFIG_UNNECESSARY_BRACES_PRODUCER,
            message: tx("Other tools can read braces around a single name as part of the file name"),
            from: from + group.from,
            to: from + group.to,
            line,
            fix: changes && "removeBraces",
            changes,
            name: names[0]!,
          },
        ];
      }
      return redundantAlternatives(pattern, group).map(({ index, other }) => {
        const { from: first, to: last } = group.alternatives[index]!;
        const name = names[index]!;
        const wider = names[other]!;
        // Two alternatives: the other one stays without the braces, which other tools can read literally.
        const changes =
          names.length === 2
            ? withoutBraces(pattern, group, wider, from)
            : index
              ? { from: from + first - 1, to: from + last }
              : { from: from + first, to: from + last + 1 };
        return {
          producer: EDITORCONFIG_REDUNDANT_ALTERNATIVE_PRODUCER,
          message:
            name === wider
              ? tx`'${name}' is already in this list`
              : tx`'${name}' adds no files to this list: '${wider}' matches them too`,
          from: from + first,
          to: from + last,
          line,
          fix: changes && "removeAlternative",
          changes,
          name,
        };
      });
    });
  });
}

/** Puts `name` in the place of the braces, unless the pattern would be read differently then. */
function withoutBraces(pattern: string, group: BraceGroup, name: string, offset: number): ChangeSpec | undefined {
  const before = pattern.slice(0, group.from);
  const after = pattern.slice(group.to);
  // `{*}*` is not `**`, and a `**` crosses folders differently at the edge of the braces.
  if (name.includes("**") || before.endsWith("**") || after.startsWith("**")) return undefined;
  if ((before.endsWith("*") && name.startsWith("*")) || (name.endsWith("*") && after.startsWith("*"))) return undefined;
  // A space or `/` at the edge of the whole pattern is dropped.
  if (name !== name.trim() || (!before.trim() && name.startsWith("/"))) return undefined;
  return { from: offset + group.from, to: offset + group.to, insert: name };
}

/**
 * Properties that change nothing because of another section: a later one for the same files (or more)
 * sets them again, or an earlier one gives those files the same value already.
 */
function propertiesOfOtherSections(all: Block[]): Problem[] {
  // The IDE reads what follows a header it can't read as part of the section above it.
  if (all.some((b) => b.line && b.pattern === null)) return [];
  const sections = all.slice(1).map((b) => ({
    pattern: parsePattern(b.pattern!),
    properties: b.properties,
    // Of a property set twice the last one applies.
    values: new Map(b.properties.map((p) => [p.key, p])),
  }));
  return sections.flatMap(({ pattern, properties, values }, i) =>
    [...values.values()].flatMap((p): Problem[] => {
      // Without a value it is still being typed.
      if (p.key === "root" || !p.value) return [];
      const problem = { from: p.from, to: p.nameTo, line: p.line, fix: "remove" as const };
      const winner = sections
        .slice(i + 1)
        .find((s) => s.values.get(p.key)?.value && covers(s.pattern, pattern))
        ?.values.get(p.key);
      if (winner)
        return [
          {
            ...problem,
            producer: EDITORCONFIG_OVERRIDDEN_PROPERTY_PRODUCER,
            message: tx`'${p.name}' has no effect: the section with line ${winner.line} sets it again for the same files`,
          },
        ];
      // Without its last line a property set twice would get the value of the first one.
      if (properties.some((other) => other.key === p.key && other !== p)) return [];
      for (const earlier of sections.slice(0, i).reverse()) {
        const other = earlier.values.get(p.key);
        if (!other || disjoint(earlier.pattern, pattern)) continue;
        // Some of the files can have another value before this one.
        if (other.value !== p.value) return [];
        if (!covers(earlier.pattern, pattern)) continue;
        // For two sections with the same files the earlier property is the one reported.
        if (covers(pattern, earlier.pattern)) return [];
        return [
          {
            ...problem,
            producer: EDITORCONFIG_REDUNDANT_PROPERTY_PRODUCER,
            message: tx`'${p.name}' already has this value for these files from line ${other.line}`,
          },
        ];
      }
      return [];
    }),
  );
}

function valid(key: string, value: string, inSection: boolean): boolean {
  const word = value.toLowerCase();
  if (!inSection) return FLAG.includes(word);
  const words = PROPERTIES.get(key);
  if (!words || word === "unset" || words.some((w) => w === word && !/^\d/.test(w))) return true;
  if (key === "indent_size" || key === "tab_width") return /^\+?\d+$/.test(word) && +word > 0 && +word <= 256;
  return key === "max_line_length" && /^\+?\d+$/.test(word) && +word < 2 ** 32;
}

export function editorConfigProblems(doc: Text): Problem[] {
  const problems: Problem[] = [];
  const all = blocks(doc);
  const topRoot = all[0]!.properties.at(-1);
  const lastRoot = all
    .slice(1)
    .flatMap((b) => b.properties)
    .findLast((p) => p.key === "root");
  // Only a fix that keeps the value the file ends with: no second or unfinished `root` goes to the top.
  const rootFix = (p: Property): Problem["fix"] => {
    if (topRoot) return topRoot.value.toLowerCase() === p.value.toLowerCase() ? "remove" : undefined;
    return p === lastRoot && valid("root", p.value, false) ? "moveToTop" : undefined;
  };
  all.forEach(({ properties }, block) => {
    const last = new Map(properties.map((p) => [p.key, p]));
    for (const p of properties) {
      const { key, name, value, line } = p;
      if (block > 0 && key === "root") {
        if (!value) continue;
        problems.push({
          producer: EDITORCONFIG_MISPLACED_ROOT_PRODUCER,
          message: tx`'${name}' has no effect inside a section`,
          from: p.from,
          to: p.to,
          line,
          fix: rootFix(p),
        });
        continue;
      }
      const winner = last.get(key)!.line;
      if (winner !== line) {
        problems.push({
          producer: EDITORCONFIG_DUPLICATE_PROPERTY_PRODUCER,
          message: tx`'${name}' is set again on line ${winner}, which overrides this value`,
          from: p.from,
          to: p.nameTo,
          line,
          fix: "remove",
        });
      }
      // Nothing after the separator yet: the value is still being typed.
      if (!value || valid(key, value, block > 0)) continue;
      const comment = /\s[#;]/.exec(value);
      problems.push({
        producer: EDITORCONFIG_INVALID_VALUE_PRODUCER,
        message:
          comment && valid(key, value.slice(0, comment.index).trim(), block > 0)
            ? tx`The comment is read as part of the value of '${name}'. Put it on its own line`
            : tx`Invalid value '${value}' for '${name}'`,
        from: p.valueFrom,
        to: p.to,
        line,
      });
    }
  });
  return [
    ...problems,
    ...propertiesOfOtherSections(all),
    ...spacesInPatterns(doc, all),
    ...needlessAlternatives(doc, all),
    ...duplicateSections(doc, all),
  ];
}

/** How many editors show each file: its diagnostics go away with the last one. */
const viewers = new Map<string, number>();

function publish(path: string, doc: Text | null) {
  const problems = doc ? editorConfigProblems(doc) : [];
  for (const producer of PRODUCERS) {
    setFileDiagnostics(
      path,
      producer,
      problems
        .filter((p) => p.producer === producer)
        .map(({ from, to, message }) => ({
          range: offsetsToRange(doc!, from, to),
          severity: "warning",
          message,
          source: "EditorConfig",
          code: null,
        })),
    );
  }
}

const inspections = (path: string) =>
  ViewPlugin.define((view) => {
    viewers.set(path, (viewers.get(path) ?? 0) + 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    publish(path, view.state.doc);
    return {
      update: (u) => {
        if (!u.docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(() => publish(path, view.state.doc), DELAY_MS);
      },
      destroy: () => {
        clearTimeout(timer);
        const remaining = (viewers.get(path) ?? 1) - 1;
        if (remaining) viewers.set(path, remaining);
        else {
          viewers.delete(path);
          publish(path, null);
        }
      },
    };
  });

/** Takes the whole line out, with the line break that follows it (or precedes the last line). */
function lineRemoval(doc: Text, number: number): { from: number; to: number } {
  const { from, to } = doc.line(number);
  return to < doc.length ? { from, to: to + 1 } : { from: Math.max(0, from - 1), to };
}

function fixLabel(fix: Problem["fix"], name = ""): string {
  if (fix === "merge") return tx("Merge duplicate sections");
  if (fix === "removeSpaces") return tx("Remove spaces");
  if (fix === "removeBraces") return tx`Remove braces around '${name}'`;
  if (fix === "removeAlternative") return tx`Remove '${name}' from the list`;
  return fix === "moveToTop" ? tx("Move to the top of the file") : tx("Remove property");
}

/** The fixes of the problems `hit` picks, those of `first` before the others. */
function fixes(
  view: EditorView,
  hit: (problem: Problem) => boolean,
  first: (problem: Problem) => boolean,
): ContributedIntention[] {
  const { doc, readOnly } = view.state;
  if (readOnly) return [];
  const profile = inspectionProfile();
  return editorConfigProblems(doc)
    .filter((p) => p.fix && profile[producerInspectionId(p.producer)]?.enabled !== false && hit(p))
    .sort((a, b) => Number(first(b)) - Number(first(a)))
    .map(({ fix, from, to, line, producer, changes, name }) => ({
      id: `${producer}.${fix}:${from}`,
      label: fixLabel(fix, name),
      quickFix: true,
      emphasis: true,
      run: () => {
        if (view.state.doc !== doc) return;
        const removal = lineRemoval(doc, line);
        view.dispatch({
          changes:
            changes ??
            (fix === "moveToTop" ? [{ from: 0, insert: `${doc.sliceString(from, to)}\n\n` }, removal] : removal),
          userEvent: "delete.quickFix",
        });
      },
    }));
}

export function editorConfigInspectionsExtension({ path, virtual, large }: EditorDocContext): Extension {
  if (virtual || large || basename(path) !== ".editorconfig") return [];
  return [
    inspections(path),
    quickFixProviders.of((view, from, to) =>
      fixes(
        view,
        (p) => from <= p.to && to >= p.from,
        (p) => p.from === from && p.to === to,
      ),
    ),
    intentionProviders.of((view) => {
      const { doc, selection } = view.state;
      const { head } = selection.main;
      const { number } = doc.lineAt(head);
      return fixes(
        view,
        (p) => p.line === number,
        (p) => p.from <= head && head <= p.to,
      );
    }),
  ];
}
