/**
 * Django template inspection: arguments in `{% url %}` tags checked against the URL pattern's
 * path converters or regex capturing groups. Dynamic arguments, regex parameters and URL names
 * whose configuration is open or unreadable are left alone.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { onIndexListChanged } from "@/platform/indexState";
import {
  DJANGO_URL_ARGUMENTS_INSPECTION,
  DJANGO_URL_ARGUMENTS_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { templateText, templateTree } from "./templateSnapshot";
import { parseDjangoTemplate, type TemplateUrlArgument, type TemplateUrlTag } from "./templates";
import {
  forgetUrlNames,
  onUrlNamesForgotten,
  projectUrlIndex,
  type UrlArgument,
  type UrlIndex,
  type UrlParams,
} from "./urls";

/** Larger templates are not parsed after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;
const URL_NAME = /^[A-Za-z0-9_:.-]+$/;
/** Escapes whose meaning matches between Python and JavaScript regular expressions. */
const SAFE_ESCAPES = new Set("dDsSwWbB.\\[](){}?+*^$|/-");

export interface UrlArgumentProblem {
  /** Offsets of the tag for missing arguments, of the argument otherwise. */
  from: number;
  to: number;
  message: string;
}

function sameParams(a: UrlParams, b: UrlParams): boolean {
  if (a.args.length !== b.args.length) return false;
  for (let i = 0; i < a.args.length; i++) {
    const left = a.args[i]!;
    const right = b.args[i]!;
    if (left.name !== right.name || left.pattern !== right.pattern || left.optional !== right.optional) return false;
  }
  const defaults = new Set(a.defaults);
  return defaults.size === new Set(b.defaults).size && b.defaults.every((key) => defaults.has(key));
}

/**
 * A JavaScript regex matching what Python's group body `pattern` matches for ASCII values, or
 * null when the construct or escapes may differ between the two engines.
 */
function groupMatcher(pattern: string): RegExp | null {
  if (!/^[\x20-\x7e\t]*$/.test(pattern)) return null;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\") {
      const next = pattern[i + 1];
      if (!next || !SAFE_ESCAPES.has(next)) return null;
      i++;
      continue;
    }
    if (c === "(" && pattern[i + 1] === "?" && pattern[i + 2] !== ":") return null;
  }
  try {
    return new RegExp(`^(?:${pattern})$`);
  } catch {
    return null;
  }
}

function argumentValue(arg: TemplateUrlArgument): string | null {
  if (arg.kind === "string") return arg.string;
  if (arg.kind === "number") return arg.value;
  return null;
}

function checkValue(
  arg: TemplateUrlArgument,
  param: UrlArgument,
  name: string,
  matcher: (pattern: string) => RegExp | null,
  out: UrlArgumentProblem[],
): void {
  const value = argumentValue(arg);
  if (value === null || !param.pattern || !/^[\x20-\x7e]*$/.test(value)) return;
  const regex = matcher(param.pattern);
  if (!regex || regex.test(value)) return;
  out.push({ from: arg.from, to: arg.to, message: tx`Argument '${name}' does not match the URL pattern` });
}

function checkTag(
  tag: TemplateUrlTag,
  params: UrlParams,
  matcher: (pattern: string) => RegExp | null,
  out: UrlArgumentProblem[],
): void {
  const named = new Map<string, UrlArgument>();
  for (const param of params.args) if (param.name) named.set(param.name, param);
  const keywords = new Map<string, TemplateUrlArgument>();
  for (const keyword of tag.kwargs) if (keyword.key) keywords.set(keyword.key, keyword);
  const missing: string[] = [];
  for (const [index, param] of params.args.entries()) {
    if (param.optional || index < tag.args.length) continue;
    if (param.name && keywords.has(param.name)) continue;
    missing.push(param.name ?? `#${index + 1}`);
  }
  if (missing.length) {
    const names = missing.map((name) => `'${name}'`).join(", ");
    out.push({ from: tag.from, to: tag.to, message: tx`The following arguments are missing: ${names}` });
  }
  for (const arg of tag.args.slice(params.args.length)) {
    const value = argumentValue(arg) ?? arg.value;
    out.push({ from: arg.from, to: arg.to, message: tx`Unexpected argument '${value}'` });
  }
  const defaults = new Set(params.defaults);
  for (const keyword of tag.kwargs) {
    if (!keyword.key || named.has(keyword.key) || defaults.has(keyword.key)) continue;
    const name = keyword.key;
    out.push({ from: keyword.from, to: keyword.to, message: tx`Unknown argument '${name}'` });
  }
  for (const [index, arg] of tag.args.slice(0, params.args.length).entries()) {
    const param = params.args[index]!;
    checkValue(arg, param, param.name ?? `#${index + 1}`, matcher, out);
  }
  for (const keyword of tag.kwargs) {
    const param = keyword.key ? named.get(keyword.key) : undefined;
    if (param) checkValue(keyword, param, keyword.key!, matcher, out);
  }
}

/**
 * Argument problems in the `{% url %}` tags of `text` according to `index`. Missing names are left
 * to the unresolved URL inspection; names with open, unknown or unreadable configuration, dynamic
 * arguments and names whose patterns disagree on their arguments are not reported.
 */
export function urlArgumentProblems(text: string, index: UrlIndex, tree?: Tree): UrlArgumentProblem[] {
  if (!index.names.length || index.readFailed) return [];
  const byName = new Map<string, Array<UrlParams | null>>();
  const known = new Set<string>();
  for (const url of index.names) {
    const list = byName.get(url.name) ?? [];
    list.push(url.params);
    byName.set(url.name, list);
    const parts = url.name.split(":");
    for (let i = 1; i < parts.length; i++) known.add(parts.slice(0, i).join(":"));
  }
  const opened = new Set(index.openNamespaces);
  const compiled = new Map<string, RegExp | null>();
  const matcher = (pattern: string): RegExp | null => {
    let regex = compiled.get(pattern);
    if (regex === undefined) {
      regex = groupMatcher(pattern);
      compiled.set(pattern, regex);
    }
    return regex;
  };
  const problems: UrlArgumentProblem[] = [];
  for (const tag of parseDjangoTemplate(text, tree).urlTags) {
    if (tag.malformed || !tag.name) continue;
    const ref = tag.name;
    const quote = text[ref.from - 1];
    if ((quote !== "'" && quote !== '"') || text[ref.to] !== quote) continue;
    // `{% url 'name'|filter %}` is not a plain name.
    if (/^\s*\|/.test(text.slice(ref.to + 1))) continue;
    const { name } = ref;
    const entries = URL_NAME.test(name) ? byName.get(name) : undefined;
    if (!entries) continue;
    const colon = name.lastIndexOf(":");
    if (colon < 0) {
      if (index.openBare) continue;
    } else {
      const namespace = name.slice(0, colon);
      if (!namespace || colon === name.length - 1 || index.openBare || !known.has(namespace)) continue;
      const parts = namespace.split(":");
      let open = false;
      for (let i = 1; i <= parts.length; i++) open ||= opened.has(parts.slice(0, i).join(":"));
      if (open) continue;
    }
    let params: UrlParams | null = null;
    let agrees = true;
    for (const entry of entries) {
      if (!entry || (params && !sameParams(params, entry))) {
        agrees = false;
        break;
      }
      params ??= entry;
    }
    if (!agrees || !params) continue;
    checkTag(tag, params, matcher, problems);
  }
  return problems;
}

export function urlArgumentInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, DJANGO_URL_ARGUMENTS_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let generation = 0;
    let offFs = () => {};
    let offIndex = () => {};
    let offRoots = () => {};
    let offProject = () => {};
    let offProfile = () => {};
    let offForgotten = () => {};

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void check(), delay);
    };

    const publish = (doc: Text, found: UrlArgumentProblem[]) => {
      setFileDiagnostics(
        path,
        DJANGO_URL_ARGUMENTS_PRODUCER,
        found.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: problem.message,
          source: "Django",
          code: null,
        })),
      );
    };

    const check = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const enabled = inspectionProfile()[DJANGO_URL_ARGUMENTS_INSPECTION]?.enabled !== false;
      let found: UrlArgumentProblem[] = [];
      if (enabled && doc.length <= MAX_LENGTH) {
        const text = templateText(doc);
        if (text.includes("url")) {
          const index = await projectUrlIndex();
          if (destroyed || current !== generation || view.state.doc !== doc) return;
          found = urlArgumentProblems(text, index, templateTree(doc));
        }
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      value.found = found;
      publish(doc, found);
    };

    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: [] as UrlArgumentProblem[],
      update: (u: { docChanged: boolean }) => {
        if (!u.docChanged) return;
        value.found = [];
        schedule(DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offFs();
        offIndex();
        offRoots();
        offProject();
        offProfile();
        offForgotten();
        release();
      },
    };

    offFs = onIdeEvent("fsChanged", (event) => {
      const changed = [...event.created, ...event.modified, ...event.removed].map(String);
      if (!changed.some((p) => /[\\/](?:urls|manage)\.py$/.test(p))) return;
      forgetUrlNames();
      schedule(0);
    });
    offIndex = onIndexListChanged(() => {
      forgetUrlNames();
      schedule(0);
    });
    offRoots = onIdeEvent("projectRootsChanged", () => {
      forgetUrlNames();
      schedule(0);
    });
    offProject = useProject.subscribe((state, previous) => {
      if (state.project?.root === previous.project?.root) return;
      forgetUrlNames();
      schedule(0);
    });
    offProfile = subscribeInspectionProfile(() => schedule(0));
    offForgotten = onUrlNamesForgotten(() => schedule(0));
    void check();
    return value;
  });

  return [plugin];
}
