/**
 * Inspections of `.editorconfig`: values the IDE does not read, properties a later line of the
 * same section overrides, and `root` inside a section. Lines are read as `ide-workspace::editorconfig`
 * reads them.
 */
import type { Extension, Text } from "@codemirror/state";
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
  EDITORCONFIG_INVALID_VALUE_PRODUCER,
  EDITORCONFIG_MISPLACED_ROOT_PRODUCER,
  inspectionProfile,
  producerInspectionId,
} from "@/platform/inspections";
import { basename } from "@/platform/project";
import { FLAG, PROPERTIES } from "./completion";

const DELAY_MS = 300;
const PRODUCERS = [
  EDITORCONFIG_INVALID_VALUE_PRODUCER,
  EDITORCONFIG_DUPLICATE_PROPERTY_PRODUCER,
  EDITORCONFIG_MISPLACED_ROOT_PRODUCER,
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

export interface Problem {
  producer: string;
  message: string;
  from: number;
  to: number;
  line: number;
  fix?: "remove" | "moveToTop";
}

/** `root` above the first section, where nothing else is read, then the properties of each section. */
function blocks(doc: Text): Property[][] {
  const out: Property[][] = [[]];
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    const text = line.text.trim();
    if (!text || /^[#;]/.test(text)) continue;
    // A header the IDE can't read (`[*.py] # Python`) still parts what was meant as two sections.
    if (text.startsWith("[")) {
      out.push([]);
      continue;
    }
    const separator = text.search(/[=:]/);
    if (separator < 0) continue;
    const name = text.slice(0, separator).trim();
    const value = text.slice(separator + 1).trim();
    if (!name || (out.length === 1 && name.toLowerCase() !== "root")) continue;
    const from = line.from + line.text.indexOf(text);
    const to = from + text.length;
    out.at(-1)!.push({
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
  const topRoot = all[0]!.at(-1);
  const lastRoot = all
    .slice(1)
    .flat()
    .findLast((p) => p.key === "root");
  // Only a fix that keeps the value the file ends with: no second or unfinished `root` goes to the top.
  const rootFix = (p: Property): Problem["fix"] => {
    if (topRoot) return topRoot.value.toLowerCase() === p.value.toLowerCase() ? "remove" : undefined;
    return p === lastRoot && valid("root", p.value, false) ? "moveToTop" : undefined;
  };
  all.forEach((properties, block) => {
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
  return problems;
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

function fixes(view: EditorView, hit: (problem: Problem) => boolean): ContributedIntention[] {
  const { doc, readOnly } = view.state;
  if (readOnly) return [];
  const profile = inspectionProfile();
  return editorConfigProblems(doc)
    .filter((p) => p.fix && profile[producerInspectionId(p.producer)]?.enabled !== false && hit(p))
    .map(({ fix, from, to, line, producer }) => ({
      id: `${producer}.${fix}:${from}`,
      label: fix === "moveToTop" ? tx("Move to the top of the file") : tx("Remove property"),
      quickFix: true,
      emphasis: true,
      run: () => {
        if (view.state.doc !== doc) return;
        const removal = lineRemoval(doc, line);
        view.dispatch({
          changes: fix === "moveToTop" ? [{ from: 0, insert: `${doc.sliceString(from, to)}\n\n` }, removal] : removal,
          userEvent: "delete.quickFix",
        });
      },
    }));
}

export function editorConfigInspectionsExtension({ path, virtual, large }: EditorDocContext): Extension {
  if (virtual || large || basename(path) !== ".editorconfig") return [];
  return [
    inspections(path),
    quickFixProviders.of((view, from, to) => fixes(view, (p) => from <= p.to && to >= p.from)),
    intentionProviders.of((view) => {
      const { doc, selection } = view.state;
      const { number } = doc.lineAt(selection.main.head);
      return fixes(view, (p) => p.line === number);
    }),
  ];
}
