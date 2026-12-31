/**
 * JetBrains' YAML inspection "Suspicious type mismatch" (`YAMLIncompatibleTypesInspection`):
 * a scalar inside a sequence whose estimated type (boolean, number or string) differs from
 * the most popular type of the scalars at the same key path in that sequence. Alt+Enter
 * wraps the scalar, or every unquoted sibling scalar, in quotes. Files covered by a JSON
 * schema are skipped.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  whenSynced,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { onServerSettled } from "@/editor/lsp/availability";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { call, commands, type Diagnostic } from "@/platform/ipc";
import { jsonSchemaMappingsCover } from "@/platform/jsonSchemaGlob";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
  YAML_INCOMPATIBLE_TYPES_INSPECTION,
  YAML_INCOMPATIBLE_TYPES_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { relativePath, useProject } from "@/platform/project";

const DEBOUNCE_MS = 300;
const PARSE_MS = 50;
/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const SOURCE = "YAML";

export type YamlScalarType = "boolean" | "number" | "string";

export interface YamlScalarTypeOptions {
  quoted?: boolean;
  /** An explicit tag such as `!!int` or `!!str`. */
  tag?: string | null;
}

export interface YamlQuoteEdit {
  from: number;
  to: number;
  insert: string;
}

export interface YamlIncompatibleTypesFinding {
  /** The scalar, including any explicit tag or anchor before it: the warning covers this range. */
  from: number;
  to: number;
  actual: YamlScalarType;
  popular: YamlScalarType;
  /** Wraps the scalar itself when the popular type is string. */
  fix: YamlQuoteEdit | null;
  /** Wraps every unquoted sibling scalar when the popular type is string and another unquoted sibling exists. */
  fixAll: YamlQuoteEdit[] | null;
}

const BOOLEAN_LITERALS = new Set([
  "true",
  "TRUE",
  "True",
  "false",
  "FALSE",
  "False",
  "on",
  "ON",
  "On",
  "off",
  "OFF",
  "Off",
  "yes",
  "YES",
  "Yes",
  "no",
  "NO",
  "No",
]);

/** The integer forms JetBrains' `YamlNumberType` accepts, including comma-grouped decimals. */
const INT_PATTERN =
  /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+|[-+]?[0-9]+(?:,[0-9]+)+)$/;

/** Decimal and hexadecimal forms Java's `Float.parseFloat` accepts, plus the special values. */
const JAVA_FLOAT_PATTERN =
  /^[+-]?(?:NaN|Infinity|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[fFdD]?|0[xX](?:[0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?|\.[0-9a-fA-F]+)[pP][+-]?\d+[fFdD]?)$/;

/** `text` without the leading and trailing ASCII whitespace and control characters `Float.parseFloat` ignores. */
function asciiTrim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 0x20) start++;
  while (end > start && text.charCodeAt(end - 1) <= 0x20) end--;
  return text.slice(start, end);
}

function isJavaFloat(text: string): boolean {
  if (text.startsWith(" ") || text.endsWith(" ")) return false;
  const trimmed = asciiTrim(text);
  return trimmed.length > 0 && JAVA_FLOAT_PATTERN.test(trimmed);
}

function isNumericTextValue(text: string): boolean {
  if (text.startsWith(" ") || text.endsWith(" ")) return false;
  return INT_PATTERN.test(text) || isJavaFloat(text);
}

/**
 * The type JetBrains estimates for a scalar, in the order boolean, number, string.
 * Quoted scalars are strings; an explicit tag restricts the types it is valid for, and a
 * numeric tag makes an unquoted value a number regardless of its text.
 */
export function estimateYamlScalarType(
  text: string,
  { quoted = false, tag = null }: YamlScalarTypeOptions = {},
): YamlScalarType {
  if (quoted) return "string";
  const explicit = tag && tag.length > 0 ? tag : null;
  if ((explicit === null || explicit.includes("bool")) && BOOLEAN_LITERALS.has(text)) return "boolean";
  if (explicit === null) {
    if (isNumericTextValue(text)) return "number";
  } else if (
    explicit.includes("int") ||
    explicit.includes("float") ||
    explicit.includes("double") ||
    explicit.includes("number")
  ) {
    return "number";
  }
  return "string";
}

interface Candidate {
  node: SyntaxNode;
  /** Warning start, including an explicit tag or anchor. */
  from: number;
  to: number;
  type: YamlScalarType;
  quoted: boolean;
  quoteChar: '"' | "'" | null;
  sequenceKey: string;
  pathKey: string;
  text: string;
}

/** The value inside any tag and anchor around it. */
function bareValue(node: SyntaxNode | null): SyntaxNode | null {
  let current = node;
  while (current && (current.name === "Tagged" || current.name === "Anchored")) {
    let inner: SyntaxNode | null = null;
    for (let child = current.lastChild; child; child = child.prevSibling) {
      if (child.name !== "Tag" && child.name !== "Anchor" && child.name !== "Comment") {
        inner = child;
        break;
      }
    }
    if (!inner) return null;
    current = inner;
  }
  return current;
}

const KEY_ESCAPES: Record<string, string> = {
  "0": "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\u0085",
  _: "\u00a0",
  L: "\u2028",
  P: "\u2029",
};

function decodeDoubleQuotedKey(value: string): string {
  if (!value.includes("\\")) return value;
  // Consume escaped backslashes in the same pass so a literal \u sequence stays literal.
  return value.replace(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)/g, (raw, code: string) => {
    if (code.length === 1) return KEY_ESCAPES[code] ?? raw;
    const point = Number.parseInt(code.slice(1), 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
  });
}

/** A mapping key as the same key path string JetBrains compares its structural siblings with. */
function keyText(pair: SyntaxNode, doc: Text): string {
  const key = pair.getChild("Key");
  if (!key) return "";
  let scalar: SyntaxNode | null = null;
  for (let child = key.firstChild; child; child = child.nextSibling) {
    if (child.name !== "?" && child.name !== ":" && child.name !== "Comment") {
      scalar = bareValue(child);
      break;
    }
  }
  if (scalar && (scalar.name === "Literal" || scalar.name === "QuotedLiteral")) {
    const raw = doc.sliceString(scalar.from, scalar.to);
    if (scalar.name === "Literal") return raw;
    if (raw.length >= 2 && raw[0] === raw[raw.length - 1]) {
      const value = raw.slice(1, -1);
      return raw[0] === "'" ? value.replaceAll("''", "'") : decodeDoubleQuotedKey(value);
    }
    return raw.slice(1);
  }
  return doc.sliceString(key.from, key.to).trim();
}

/** The scalar candidate at `node`, or null when it is a mapping key or outside a sequence. */
function candidateAt(node: SyntaxNode, doc: Text): Candidate | null {
  let parent = node.parent;
  for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.name === "Key") return null;
  }

  const quoted = node.name === "QuotedLiteral";
  const raw = doc.sliceString(node.from, node.to);
  let tag: string | null = null;
  let from = node.from;
  while (parent && (parent.name === "Tagged" || parent.name === "Anchored")) {
    from = parent.from;
    if (parent.name === "Tagged") {
      const tagNode = parent.getChild("Tag");
      if (tagNode) tag = doc.sliceString(tagNode.from, tagNode.to);
    }
    parent = parent.parent;
  }

  const keys: string[] = [];
  let sequenceKey: string | null = null;
  for (let at = parent; at; at = at.parent) {
    if (at.name === "BlockSequence" || at.name === "FlowSequence") {
      sequenceKey = `${at.name}:${at.from}:${at.to}`;
      break;
    }
    if (at.name === "Pair") keys.push(keyText(at, doc));
  }
  if (!sequenceKey) return null;
  keys.reverse();

  return {
    node,
    from,
    to: node.to,
    type: estimateYamlScalarType(raw, { quoted, tag }),
    quoted,
    quoteChar: quoted ? (raw[0] === "'" ? "'" : '"') : null,
    sequenceKey,
    pathKey: JSON.stringify(keys),
    text: raw,
  };
}

function quoteScalar(text: string, quote: '"' | "'"): string {
  if (quote === '"') return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `'${text.replaceAll("'", "''")}'`;
}

function wrapEdit(member: Candidate, quote: '"' | "'"): YamlQuoteEdit {
  return { from: member.node.from, to: member.node.to, insert: quoteScalar(member.text, quote) };
}

/** Sequence scalar type mismatches in `state`, in source order. */
export function yamlIncompatibleTypesFindings(state: EditorState): YamlIncompatibleTypesFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_MS) ?? syntaxTree(state);
  const doc = state.doc;
  const candidates: Candidate[] = [];
  tree.topNode.cursor().iterate((cursor) => {
    if (cursor.name !== "Literal" && cursor.name !== "QuotedLiteral") return;
    const candidate = candidateAt(cursor.node, doc);
    if (candidate) candidates.push(candidate);
  });
  candidates.sort((a, b) => a.from - b.from || a.to - b.to);

  const groups = new Map<string, Map<string, Candidate[]>>();
  for (const candidate of candidates) {
    let byPath = groups.get(candidate.sequenceKey);
    if (!byPath) {
      byPath = new Map();
      groups.set(candidate.sequenceKey, byPath);
    }
    let members = byPath.get(candidate.pathKey);
    if (!members) {
      members = [];
      byPath.set(candidate.pathKey, members);
    }
    members.push(candidate);
  }

  const findings: YamlIncompatibleTypesFinding[] = [];
  for (const byPath of groups.values()) {
    for (const members of byPath.values()) {
      const counts = new Map<YamlScalarType, number>();
      for (const member of members) counts.set(member.type, (counts.get(member.type) ?? 0) + 1);
      let popular: YamlScalarType | null = null;
      let best = 0;
      for (const [type, count] of counts) {
        if (popular === null || count > best) {
          popular = type;
          best = count;
        }
      }
      if (popular === null) continue;
      const firstQuoted = members.find((member) => member.quoted);
      const quote: '"' | "'" = firstQuoted?.quoteChar ?? '"';
      for (const member of members) {
        if (member.type === popular) continue;
        let fix: YamlQuoteEdit | null = null;
        let fixAll: YamlQuoteEdit[] | null = null;
        if (popular === "string") {
          fix = wrapEdit(member, quote);
          if (members.some((other) => other !== member && !other.quoted)) {
            fixAll = members
              .filter((other) => !other.quoted)
              .map((other) => wrapEdit(other, quote))
              .sort((a, b) => a.from - b.from || a.to - b.to);
          }
        }
        findings.push({
          from: member.from,
          to: member.to,
          actual: member.type,
          popular,
          fix,
          fixAll,
        });
      }
    }
  }
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[YAML_INCOMPATIBLE_TYPES_INSPECTION]?.enabled ?? enabledByDefault(YAML_INCOMPATIBLE_TYPES_INSPECTION);

function problemsOf(doc: Text, findings: readonly YamlIncompatibleTypesFinding[]): Diagnostic[] {
  return findings.map((finding) => ({
    range: offsetsToRange(doc, finding.from, finding.to),
    severity: "warning",
    message: tx`The type of value is '${finding.actual}' while other values use type '${finding.popular}'`,
    source: SOURCE,
    code: YAML_INCOMPATIBLE_TYPES_INSPECTION,
  }));
}

/** Whether a JSON Schema mapping in the project's settings covers `path`. */
function locallySchemaCovered(path: string): boolean {
  const { project, settings } = useProject.getState();
  const mappings = settings?.jsonSchemas;
  if (!project || !Array.isArray(mappings) || mappings.length === 0) return false;
  const root = ipcPath(project.root);
  const normalizedRoot = root.length > 1 ? root.replace(/\/+$/, "") : root;
  const file = ipcPath(path);
  if (!isSameOrInside(file, normalizedRoot)) return false;
  const linked = project.workspace?.projects;
  // A linked project's files follow its own settings.
  if (linked?.some((dir) => !isSameOrInside(normalizedRoot, dir) && isSameOrInside(file, dir))) return false;
  return jsonSchemaMappingsCover(mappings, relativePath(normalizedRoot, file), normalizedRoot);
}

interface LatestFindings {
  doc: Text;
  findings: YamlIncompatibleTypesFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();

/** Reports YAML scalars whose type differs from their structural siblings and offers quote fixes. */
export function yamlIncompatibleTypesExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "yaml" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, YAML_INCOMPATIBLE_TYPES_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let generation = 0;
    let lastProject = useProject.getState().project;
    let lastSettings = useProject.getState().settings;

    const clear = () => {
      latestFindings.delete(view);
      setFileDiagnostics(ctx.path, YAML_INCOMPATIBLE_TYPES_PRODUCER, []);
    };

    const run = () => {
      if (destroyed) return;
      const request = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile) || doc.length > MAX_LENGTH || locallySchemaCovered(ctx.path)) {
        clear();
        return;
      }
      const findings = yamlIncompatibleTypesFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      void (async () => {
        let schemas: string[] = [];
        try {
          await whenSynced(view);
          if (destroyed || request !== generation || view.state.doc !== doc) return;
          const reported = await call(commands.lspDocumentSchemas(ctx.doc));
          schemas = Array.isArray(reported) ? reported : [];
        } catch {
          schemas = [];
        }
        if (destroyed || request !== generation || view.state.doc !== doc) return;
        const current = inspectionProfile();
        if (!isOn(current) || locallySchemaCovered(ctx.path) || schemas.length > 0) {
          clear();
          return;
        }
        latestFindings.set(view, { doc, findings });
        setFileDiagnostics(ctx.path, YAML_INCOMPATIBLE_TYPES_PRODUCER, [
          ...applyProfile(current, YAML_INCOMPATIBLE_TYPES_PRODUCER, problemsOf(doc, findings)),
        ]);
      })();
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      generation++;
      latestFindings.delete(view);
      timer = setTimeout(run, delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    const offProject = useProject.subscribe((state) => {
      if (state.project === lastProject && state.settings === lastSettings) return;
      lastProject = state.project;
      lastSettings = state.settings;
      schedule(0);
    });
    const offSettled = onServerSettled(() => schedule(0));
    run();

    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        offProfile();
        offProject();
        offSettled();
        latestFindings.delete(view);
        release();
      },
    };
  });

  const reports = (doc: Text, pos: number) =>
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === YAML_INCOMPATIBLE_TYPES_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
    if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
    const { doc } = current;
    const out: ContributedIntention[] = [];
    for (const finding of current.findings) {
      if (from > finding.to || to < finding.from) continue;
      if (!reports(doc, finding.from)) continue;
      if (finding.fix) {
        out.push({
          id: `yaml.incompatibleTypes.wrapQuotes:${finding.from}:${finding.to}`,
          label: tx`Wrap with quotes`,
          quickFix: true,
          run: () => {
            if (view.state.readOnly || view.state.doc !== doc) return;
            if (!isOn(inspectionProfile()) || !reports(view.state.doc, finding.from)) return;
            const still = yamlIncompatibleTypesFindings(view.state).find(
              (f) =>
                f.from === finding.from &&
                f.to === finding.to &&
                f.actual === finding.actual &&
                f.popular === finding.popular,
            );
            if (!still?.fix) return;
            view.dispatch({ changes: still.fix, userEvent: "input" });
          },
        });
      }
      if (finding.fixAll) {
        out.push({
          id: `yaml.incompatibleTypes.wrapAllQuotes:${finding.from}:${finding.to}`,
          label: tx`Wrap all scalars in sequence with quotes`,
          quickFix: true,
          run: () => {
            if (view.state.readOnly || view.state.doc !== doc) return;
            if (!isOn(inspectionProfile()) || !reports(view.state.doc, finding.from)) return;
            const still = yamlIncompatibleTypesFindings(view.state).find(
              (f) =>
                f.from === finding.from &&
                f.to === finding.to &&
                f.actual === finding.actual &&
                f.popular === finding.popular,
            );
            if (!still?.fixAll) return;
            view.dispatch({ changes: still.fixAll, userEvent: "input" });
          },
        });
      }
    }
    return out;
  };

  return [
    plugin,
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
