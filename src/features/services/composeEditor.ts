/**
 * Docker Compose editor support: completes and navigates (`⌘`-click / `⌘B`)
 * internal references (`depends_on`, `links`, `volumes_from`, `extends.service`,
 * `networks`, `volumes`, `configs`, `secrets`) to their declarations in the
 * Compose file. Schema completion and validation come from `yaml-language-server`
 * (`languages/yaml.toml`, `ide-sdk::apply` and `ide-lsp::compose`).
 */
import {
  insertCompletionText,
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { CONTRIBUTED_DEFINITION, type ContributedDefinition, type EditorDocContext } from "@/editor/api";
import { isComposeFile, isYamlFile } from "./compose";

// ---------------------------------------------------------------------------
// Compose declarations & internal reference resolution

export interface ComposeDeclaration {
  name: string;
  line: number;
  from: number;
  to: number;
}

export interface ComposeDocumentModel {
  services: Map<string, ComposeDeclaration>;
  networks: Map<string, ComposeDeclaration>;
  volumes: Map<string, ComposeDeclaration>;
  configs: Map<string, ComposeDeclaration>;
  secrets: Map<string, ComposeDeclaration>;
}

/** Strip `# ...` comments outside of single/double quotes. */
function stripInlineComment(line: string): { code: string; commentStart: number | null } {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return { code: line.slice(0, i), commentStart: i };
    }
  }
  return { code: line, commentStart: null };
}

export function parseComposeDocument(text: string): ComposeDocumentModel {
  const model: ComposeDocumentModel = {
    services: new Map(),
    networks: new Map(),
    volumes: new Map(),
    configs: new Map(),
    secrets: new Map(),
  };
  const lines = text.split("\n");
  let offset = 0;
  let section: keyof ComposeDocumentModel | null = null;
  let sectionChildIndent: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const line = raw.replace(/\r$/, "");
    const { code } = stripInlineComment(line);
    if (code.trim()) {
      const lead = code.length - code.trimStart().length;
      if (lead === 0) {
        const m = /^([A-Za-z0-9._-]+)\s*:/.exec(code);
        const top = m?.[1];
        if (top === "services" || top === "networks" || top === "volumes" || top === "configs" || top === "secrets") {
          section = top;
          sectionChildIndent = null;
        } else {
          section = null;
          sectionChildIndent = null;
        }
      } else if (section) {
        sectionChildIndent ??= lead;
        if (lead === sectionChildIndent) {
          const m = /^(\s*)("([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))\s*:/.exec(code);
          if (m) {
            const name = (m[3] ?? m[4] ?? m[5])!;
            const rawToken = m[2]!;
            const from = offset + m[1]!.length + (rawToken.startsWith('"') || rawToken.startsWith("'") ? 1 : 0);
            const to = from + name.length;
            model[section].set(name, { name, line: i, from, to });
          }
        }
      }
    }
    offset += raw.length + 1;
  }
  return model;
}

function ancestorPathAt(
  lines: readonly string[],
  lineIndex: number,
  targetIndent: number,
): { path: string[]; parentLine: number } {
  const path: string[] = [];
  let curIndent = targetIndent;
  let parentLine = -1;
  for (let i = lineIndex - 1; i >= 0; i--) {
    const { code } = stripInlineComment(lines[i]!.replace(/\r$/, ""));
    if (!code.trim()) continue;
    const rawLead = code.length - code.trimStart().length;
    const listMatch = /^(\s*)-\s+("([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))\s*:/.exec(code);
    if (listMatch) {
      const keyIndent = listMatch[1]!.length + 2;
      if (keyIndent < curIndent) {
        const key = (listMatch[3] ?? listMatch[4] ?? listMatch[5])!;
        path.unshift(key);
        if (parentLine < 0) parentLine = i;
        curIndent = listMatch[1]!.length;
      }
      continue;
    }
    if (rawLead < curIndent) {
      const m = /^(\s*)("([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))\s*:/.exec(code);
      if (m) {
        const key = (m[3] ?? m[4] ?? m[5])!;
        path.unshift(key);
        if (parentLine < 0) parentLine = i;
        curIndent = rawLead;
        if (curIndent === 0) break;
      }
    }
  }
  return { path, parentLine };
}

/** The name a list item starts with, when nothing but an opening quote comes before it. */
const ITEM_NAME = /^["']?([A-Za-z0-9._-]*)$/;

/**
 * The item of an inline list (`depends_on: [web, db]`, on one line or several) that `col` is in:
 * the path of the key holding the list, and the item's text up to `col`.
 */
function inlineListItemAt(
  lines: readonly string[],
  lineIndex: number,
  col: number,
): { path: string[]; text: string } | null {
  const codes: string[] = [];
  for (let i = lineIndex; i >= 0; i--) {
    const { code } = stripInlineComment(lines[i]!.replace(/\r$/, ""));
    codes.unshift(i === lineIndex ? code.slice(0, col) : code);
    if (/^\s*-\s/.test(code)) return null;
    const m = /^(\s*)("([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))\s*:(?=\s|$)\s*/.exec(codes[0]!);
    if (!m) continue;
    codes[0] = codes[0]!.slice(m[0].length);
    if (!codes[0].startsWith("[")) return null;
    const list = codes.join("\n");
    let start = 1;
    let quote: string | null = null;
    for (let k = 1; k < list.length; k++) {
      const ch = list[k]!;
      if (quote) {
        if (ch === "\\" && quote === '"') k++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ",") start = k + 1;
      else if ("[]{}".includes(ch)) return null;
    }
    const key = (m[3] ?? m[4] ?? m[5])!;
    return { path: [...ancestorPathAt(lines, i, m[1]!.length).path, key], text: list.slice(start).trimStart() };
  }
  return null;
}

function collectSiblingKeys(
  lines: readonly string[],
  lineIndex: number,
  parentLine: number,
  keyIndent: number,
): Set<string> {
  const siblings = new Set<string>();
  const parentIndent = parentLine >= 0 ? lines[parentLine]!.length - lines[parentLine]!.trimStart().length : -1;
  const start = parentLine >= 0 ? parentLine + 1 : 0;
  for (let i = start; i < lines.length; i++) {
    if (i === lineIndex) continue;
    const { code } = stripInlineComment(lines[i]!.replace(/\r$/, ""));
    if (!code.trim()) continue;
    const lead = code.length - code.trimStart().length;
    if (parentIndent >= 0 && lead <= parentIndent) break;
    if (lead === keyIndent) {
      const m = /^(\s*)("([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))\s*:/.exec(code);
      if (m) siblings.add((m[3] ?? m[4] ?? m[5])!);
    }
  }
  return siblings;
}

function applyText(insertText: string) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    view.dispatch({
      ...insertCompletionText(view.state, insertText, from, to),
      userEvent: "input.complete",
      annotations: pickedCompletion.of(completion),
    });
  };
}

/**
 * Completes internal Compose references (`depends_on`, `links`, `volumes_from`, `extends.service`,
 * `networks`, `volumes`, `configs`, `secrets`); schema keys and values come from `yaml-language-server`.
 */
export function composeCompletionsAt(text: string, pos: number, explicit: boolean): CompletionResult | null {
  const lines = text.split("\n");
  let offset = 0;
  let lineIndex = 0;
  for (let i = 0; i < lines.length; i++) {
    const next = offset + lines[i]!.length + 1;
    if (pos < next || i === lines.length - 1) {
      lineIndex = i;
      break;
    }
    offset = next;
  }
  const rawLine = lines[lineIndex]!.replace(/\r$/, "");
  const col = Math.max(0, Math.min(rawLine.length, pos - offset));
  const { code, commentStart } = stripInlineComment(rawLine);
  if (commentStart !== null && col > commentStart) return null;

  const before = code.slice(0, col);
  const after = code.slice(col);
  const model = parseComposeDocument(text);

  const inlineItem = inlineListItemAt(lines, lineIndex, col);

  // 1. Value after `key: <value>` (e.g. `extends.service: <svc>`, `volumes[].source: <vol>`)
  const valMatch = /^(\s*)(?:-\s+)?("([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))\s*:\s*([A-Za-z0-9._-]*)$/.exec(before);
  if (valMatch && !inlineItem) {
    const leadSpaces = valMatch[1]!;
    const isListKey = /^\s*-\s+/.test(before);
    const keyIndent = isListKey ? leadSpaces.length + 2 : leadSpaces.length;
    const key = (valMatch[3] ?? valMatch[4] ?? valMatch[5])!;
    const prefix = valMatch[6]!;
    if (!explicit && !prefix) return null;
    const from = pos - prefix.length;
    const endMatch = /^[A-Za-z0-9._-]*/.exec(after);
    const to = pos + (endMatch?.[0].length ?? 0);
    const { path } = ancestorPathAt(lines, lineIndex, keyIndent);

    if (path.length === 3 && path[0] === "services") {
      const currentService = path[1]!;
      const section = path[2];
      if (section === "extends" && key === "service") {
        const services = [...model.services.keys()].filter((s) => s !== currentService);
        return {
          from,
          to,
          validFor: /^[A-Za-z0-9._-]*$/,
          options: services.map((s) => ({
            label: s,
            type: "constant",
            icon: "file-docker",
            typeText: "service",
            apply: applyText(s),
          })),
        };
      }
      if ((section === "volumes" || section === "configs" || section === "secrets") && key === "source") {
        const names = [...model[section].keys()];
        return {
          from,
          to,
          validFor: /^[A-Za-z0-9._-]*$/,
          options: names.map((n) => ({
            label: n,
            type: "constant",
            icon: section === "volumes" ? "docker-volumes" : undefined,
            typeText: section.slice(0, -1),
            apply: applyText(n),
          })),
        };
      }
    }
    return null;
  }

  // 2. Sequence item `- <ref>` or `[<ref>]`, quoted or not, under `depends_on`, `links`, `volumes_from`, `networks`, `volumes`, `configs`, `secrets`
  const dashMatch = /^(\s*)-\s+/.exec(before);
  const itemText = inlineItem?.text ?? (dashMatch && before.slice(dashMatch[0].length));
  const itemMatch = itemText === null ? null : ITEM_NAME.exec(itemText);
  if (inlineItem && !itemMatch) return null;
  if (itemMatch) {
    const prefix = itemMatch[1]!;
    if (!explicit && !prefix) return null;
    const from = pos - prefix.length;
    const endMatch = /^[A-Za-z0-9._-]*/.exec(after);
    const to = pos + (endMatch?.[0].length ?? 0);
    const path = inlineItem?.path ?? ancestorPathAt(lines, lineIndex, dashMatch![1]!.length + 1).path;
    if (path.length === 3 && path[0] === "services") {
      const currentService = path[1]!;
      const section = path[2];
      if (section === "depends_on" || section === "links" || section === "volumes_from") {
        const services = [...model.services.keys()].filter((s) => s !== currentService);
        return {
          from,
          to,
          validFor: /^[A-Za-z0-9._-]*$/,
          options: services.map((s) => ({
            label: s,
            type: "constant",
            icon: "file-docker",
            typeText: "service",
            apply: applyText(s),
          })),
        };
      }
      if (section === "networks") {
        const nets = [...new Set([...model.networks.keys(), "default"])];
        return {
          from,
          to,
          validFor: /^[A-Za-z0-9._-]*$/,
          options: nets.map((n) => ({
            label: n,
            type: "constant",
            icon: "docker-networks",
            typeText: "network",
            apply: applyText(n),
          })),
        };
      }
      if (section === "volumes") {
        const vols = [...model.volumes.keys()];
        if (!vols.length) return null;
        return {
          from,
          to,
          validFor: /^[A-Za-z0-9._-]*$/,
          options: vols.map((v) => ({
            label: v,
            type: "constant",
            icon: "docker-volumes",
            typeText: "volume",
            apply: applyText(text[to] === ":" ? v : `${v}:`),
          })),
        };
      }
      if (section === "configs" || section === "secrets") {
        const names = [...model[section].keys()];
        return {
          from,
          to,
          validFor: /^[A-Za-z0-9._-]*$/,
          options: names.map((n) => ({
            label: n,
            type: "constant",
            typeText: section.slice(0, -1),
            apply: applyText(n),
          })),
        };
      }
    }
    return null;
  }

  // 3. Mapping key under `services.<svc>.depends_on` or `services.<svc>.networks`
  const keyMatch = /^(\s*)([A-Za-z0-9._-]*)$/.exec(before);
  if (keyMatch) {
    const indentStr = keyMatch[1]!;
    const prefix = keyMatch[2]!;
    if (!explicit && !prefix) return null;
    const keyIndent = indentStr.length;
    const from = pos - prefix.length;
    const endMatch = /^[A-Za-z0-9._-]*/.exec(after);
    const to = pos + (endMatch?.[0].length ?? 0);
    const hasColonAfter = /^\s*:/.test(after.slice(endMatch?.[0].length ?? 0));
    const { path, parentLine } = ancestorPathAt(lines, lineIndex, keyIndent);
    if (path.length === 3 && path[0] === "services") {
      const currentService = path[1]!;
      const section = path[2];
      const siblings = collectSiblingKeys(lines, lineIndex, parentLine, keyIndent);
      if (section === "depends_on") {
        const services = [...model.services.keys()].filter((s) => s !== currentService && !siblings.has(s));
        return {
          from,
          to,
          validFor: /^[A-Za-z0-9._-]*$/,
          options: services.map((s) => ({
            label: s,
            type: "property",
            icon: "file-docker",
            typeText: "service",
            apply: applyText(hasColonAfter ? s : `${s}:\n${indentStr}  condition: service_started`),
          })),
        };
      }
      if (section === "networks") {
        const nets = [...new Set([...model.networks.keys(), "default"])].filter((n) => !siblings.has(n));
        return {
          from,
          to,
          validFor: /^[A-Za-z0-9._-]*$/,
          options: nets.map((n) => ({
            label: n,
            type: "property",
            icon: "docker-networks",
            typeText: "network",
            apply: applyText(hasColonAfter ? n : `${n}:`),
          })),
        };
      }
    }
  }

  return null;
}

function wordBoundsAt(lineText: string, col: number): { word: string; startCol: number; endCol: number } | null {
  const isWord = (ch: string) => /[A-Za-z0-9._-]/.test(ch);
  let start = col;
  let end = col;
  while (start > 0 && isWord(lineText[start - 1]!)) start--;
  while (end < lineText.length && isWord(lineText[end]!)) end++;
  if (start >= end) return null;
  return { word: lineText.slice(start, end), startCol: start, endCol: end };
}

const modelCache = new WeakMap<EditorState["doc"], { text: string; model: ComposeDocumentModel }>();

function cachedComposeModel(doc: EditorState["doc"]): { text: string; model: ComposeDocumentModel } {
  const hit = modelCache.get(doc);
  if (hit) return hit;
  const text = doc.toString();
  const entry = { text, model: parseComposeDocument(text) };
  modelCache.set(doc, entry);
  return entry;
}

/** What may stand before a whole name on its line: a list dash, a bracket, a comma or a key (group 1). */
const NAME_START =
  /(?:^\s*(?:-\s+)?|(?:^|[^$])[[{]\s*|,\s*|([A-Za-z0-9._-]+)["']?\s*:(?:\s+|(?=["'])))(?:[&!]\S*\s+)*["']?$/;
const NAME_END = /^["']?(?:$|[\s,\]}:])/;

/** What the names under `services.<svc>.<section>` refer to. */
function referencedDeclarations(model: ComposeDocumentModel, section: string): Map<string, ComposeDeclaration> | null {
  switch (section) {
    case "depends_on":
    case "links":
    case "volumes_from":
    case "extends":
      return model.services;
    case "networks":
    case "volumes":
    case "configs":
    case "secrets":
      return model[section];
    default:
      return null;
  }
}

/** Resolves a service, network, volume, config or secret reference at `pos` to its declaration. */
export function resolveComposeReferenceAt(state: EditorState, pos: number): ComposeDeclaration | null {
  const clamped = Math.max(0, Math.min(pos, state.doc.length));
  const line = state.doc.lineAt(clamped);
  const { code, commentStart } = stripInlineComment(line.text);
  const col = clamped - line.from;
  if (commentStart !== null && col > commentStart) return null;
  const wordInfo = wordBoundsAt(code, col);
  if (!wordInfo) return null;

  const { text, model } = cachedComposeModel(state.doc);
  const lines = text.split("\n");
  const lineIndex = line.number - 1;
  const isListKey = /^\s*-\s+[A-Za-z0-9._-]+\s*:/.test(code);
  const isListItem = /^\s*-\s+/.test(code);
  const rawLead = code.length - code.trimStart().length;
  const lead = isListKey ? rawLead + 2 : isListItem ? rawLead + 1 : rawLead;
  const inlineItem = inlineListItemAt(lines, lineIndex, col);
  const { path, parentLine } = inlineItem
    ? { path: inlineItem.path, parentLine: -1 }
    : ancestorPathAt(lines, lineIndex, lead);
  if (path.length !== 3 || path[0] !== "services") return null;

  const section = path[2]!;
  const declarations = referencedDeclarations(model, section);
  if (!declarations) return null;
  const before = code.slice(0, wordInfo.startCol);
  const after = code.slice(wordInfo.endCol);
  // Only a whole name is a reference: not a link's alias, a folder of a path or a part of `data-${ENV}`.
  const start = NAME_START.exec(before);
  if (!start || !NAME_END.test(after)) return null;
  if (inlineItem) return ITEM_NAME.test(inlineItem.text) ? (declarations.get(wordInfo.word) ?? null) : null;
  // The comma of `- data:/data:ro,z` separates options, and `front: { aliases: [db] }` holds a list of its own.
  if (start[0].startsWith(",") && /^\s*-\s+[^[{]/.test(code)) return null;
  if (/:\s*\[[^\]]*$/.test(before)) return null;

  const key = start[1];
  if (section === "extends") {
    // With `file`, the service is declared in that file.
    if (!/^\s*["']?service\b/.test(before) || collectSiblingKeys(lines, lineIndex, parentLine, lead).has("file")) {
      return null;
    }
  } else if (key) {
    if (key !== "source") return null;
  } else if (section !== "depends_on" && section !== "networks" && /^(?:["']\s*:|\s*:(?:\s|$))/.test(after)) {
    // `source` and `target` themselves.
    return null;
  }
  return declarations.get(wordInfo.word) ?? null;
}

function composeCompletion(path: string): CompletionSource {
  return (ctx: CompletionContext): CompletionResult | null => {
    const { text } = cachedComposeModel(ctx.state.doc);
    if (!isComposeFile(path, text)) return null;
    return composeCompletionsAt(text, ctx.pos, ctx.explicit);
  };
}

export function composeEditorExtension(ctx: EditorDocContext): Extension {
  const path = ctx.path;
  if (ctx.virtual || !isYamlFile(path)) return [];
  const completion = composeCompletion(path);
  return EditorState.languageData.of((state, pos) => {
    const { text } = cachedComposeModel(state.doc);
    if (!isComposeFile(path, text)) return [];
    const refTarget = resolveComposeReferenceAt(state, pos);
    return [
      {
        openideaCompletion: completion,
        ...(refTarget
          ? {
              [CONTRIBUTED_DEFINITION]: ((view: EditorView) => {
                view.dispatch({
                  selection: { anchor: refTarget.from, head: refTarget.to },
                  scrollIntoView: true,
                });
                return true;
              }) satisfies ContributedDefinition,
            }
          : {}),
      },
    ];
  });
}
