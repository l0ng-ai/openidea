/**
 * Configurable file nesting in the default Project view (IDEA's "File Nesting…").
 * Within one directory a file nests under another when stripping a rule's
 * suffixes leaves the same name (`handler.go` ← `handler_test.go`). A `*` in the
 * child suffix matches any characters (`.tsx` ← `.*.tsx`). Off by default; the
 * switch and rules persist in localStorage.
 */
import { create } from "zustand";
import type { ProjectNode, TreeModel } from "./model";

export interface FileNestingRule {
  /** Suffix of the parent file's name (`handler.go`). */
  parent: string;
  /** Suffix of the nested child's name (`handler_test.go`); `*` matches any characters. */
  child: string;
}

export interface FileNestingConfig {
  enabled: boolean;
  rules: readonly FileNestingRule[];
}

const nest = (parent: string, ...children: string[]) => children.map((child) => ({ parent, child }));

/** What a TypeScript compiler writes next to a source file, or a minifier next to a script. */
const COMPILED = [".js", ".js.map", ".d.ts", ".d.ts.map"];
const MINIFIED = [".min.js", ".min.js.map"];

/**
 * In order: a source file takes its whole output before the output's own files nest under a script,
 * and a minified file goes under its script before it can take its own source map.
 */
export const DEFAULT_FILE_NESTING_RULES: readonly FileNestingRule[] = [
  ...nest(".go", "_test.go"),
  ...nest(".tsx", ".test.tsx", ".jsx", ".jsx.map", ...COMPILED, ...MINIFIED),
  ...nest(".ts", ...COMPILED, ...MINIFIED),
  ...nest(".mts", ".mjs", ".mjs.map", ".d.mts", ".d.mts.map"),
  ...nest(".cts", ".cjs", ".cjs.map", ".d.cts", ".d.cts.map"),
  ...nest(".js", ...MINIFIED, ".js.map", ".d.ts", ".d.ts.map"),
  ...nest(".scss", ".css", ".css.map", ".min.css", ".min.css.map"),
  ...nest(".sass", ".css", ".css.map", ".min.css", ".min.css.map"),
  ...nest(".less", ".css", ".css.map", ".min.css", ".min.css.map"),
  ...nest(".css", ".min.css", ".min.css.map", ".css.map"),
];

export const DEFAULT_FILE_NESTING: FileNestingConfig = { enabled: false, rules: DEFAULT_FILE_NESTING_RULES };

const STORAGE_KEY = "openidea.projectTree.fileNesting";

function readConfig(): FileNestingConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_FILE_NESTING;
    const parsed = JSON.parse(raw) as Partial<FileNestingConfig>;
    return { enabled: parsed.enabled === true, rules: validRules(parsed.rules ?? []) };
  } catch {
    return DEFAULT_FILE_NESTING;
  }
}

/** Rules that can ever match: both suffixes non-empty and different, no duplicates. */
export function validRules(rules: readonly FileNestingRule[]): FileNestingRule[] {
  const seen = new Set<string>();
  const out: FileNestingRule[] = [];
  for (const rule of rules) {
    const parent = typeof rule?.parent === "string" ? rule.parent : "";
    const child = typeof rule?.child === "string" ? rule.child : "";
    if (!parent || !child || parent === child) continue;
    const key = `${parent}\u0000${child}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ parent, child });
  }
  return out;
}

export const useFileNesting = create<{ config: FileNestingConfig }>(() => ({ config: readConfig() }));

export function setFileNestingConfig(config: FileNestingConfig) {
  const normalized: FileNestingConfig = { enabled: config.enabled, rules: validRules(config.rules) };
  useFileNesting.setState({ config: normalized });
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    /* storage unavailable or full: the choice just isn't remembered */
  }
}

/** The stem of `name` once its non-empty `suffix` falls off; null when the suffix doesn't apply. */
const stemOf = (name: string, suffix: string): string | null => {
  if (!suffix || name.length <= suffix.length || !name.endsWith(suffix)) return null;
  return name.slice(0, name.length - suffix.length);
};

/**
 * The stems `name` can have once the child `suffix` falls off, longest first. A
 * literal suffix leaves one at most; a `*` can match from several places
 * (`Button.dark.stories.tsx` is `Button.dark` or `Button` for `.*.tsx`).
 */
function childStems(name: string, suffix: string): string[] {
  if (!suffix.includes("*")) {
    const stem = stemOf(name, suffix);
    return stem === null ? [] : [stem];
  }
  const parts = suffix.split("*");
  const tail = parts.pop()!;
  if (!name.endsWith(tail)) return [];
  const matchesFrom = (start: number) => {
    if (!name.startsWith(parts[0]!, start)) return false;
    let at = start;
    for (const part of parts) {
      const found = name.indexOf(part, at);
      if (found < 0) return false;
      at = found + part.length;
    }
    return at <= name.length - tail.length;
  };
  const stems: string[] = [];
  for (let end = name.length - 1; end > 0; end--) if (matchesFrom(end)) stems.push(name.slice(0, end));
  return stems;
}

const nestable = (node: ProjectNode) => !node.dir && !node.placeholder && !node.group && !node.member;

export interface NestedSiblings {
  /** The directory's rows with nested children taken out (original order kept). */
  nodes: ProjectNode[];
  /** Children nested under a parent file, by its key. */
  nested: ReadonlyMap<string, ProjectNode[]>;
}

/**
 * Applies the rules to one directory's rows: each file nests under the first
 * eligible parent of the first rule whose suffixes leave matching stems; of several
 * parents a `*` allows, the closest name that isn't nested itself. A file nested
 * under a parent never becomes a parent, nor a parent a nested file, so nesting stays
 * one level deep and every file appears once. Null when nothing nests.
 */
export function nestSiblings(nodes: readonly ProjectNode[], rules: readonly FileNestingRule[]): NestedSiblings | null {
  const files = nodes.filter(nestable);
  if (!files.length || !rules.length) return null;
  const parentOf = new Map<ProjectNode, ProjectNode>();
  const childrenOf = new Map<ProjectNode, ProjectNode[]>();
  for (const rule of rules) {
    const parentByStem = new Map<string, ProjectNode>();
    for (const file of files) {
      const stem = stemOf(file.label, rule.parent);
      if (stem !== null && !parentOf.has(file)) parentByStem.set(stem, file);
    }
    if (!parentByStem.size) continue;
    // Shorter names first: whether `Button.dark.tsx` nests is known before its own variants look for a parent.
    const order = rule.child.includes("*") ? [...files].sort((a, b) => a.label.length - b.label.length) : files;
    for (const child of order) {
      if (parentOf.has(child) || childrenOf.has(child)) continue;
      for (const stem of childStems(child.label, rule.child)) {
        const parent = parentByStem.get(stem);
        if (!parent || parent === child || parentOf.has(parent)) continue;
        parentOf.set(child, parent);
        childrenOf.set(parent, []);
        break;
      }
    }
  }
  if (!childrenOf.size) return null;
  // In the directory's order, whichever rule nested them.
  for (const child of files) {
    const parent = parentOf.get(child);
    if (parent) childrenOf.get(parent)!.push(child);
  }
  const nested = new Map<string, ProjectNode[]>();
  const top: ProjectNode[] = [];
  for (const node of nodes) {
    if (parentOf.has(node)) continue;
    const kids = childrenOf.get(node);
    if (kids) nested.set(node.key, kids);
    top.push(node);
  }
  return { nodes: top, nested };
}

/** Nests files under their parents in every directory of the model. */
export function withFileNesting(model: TreeModel, rules: readonly FileNestingRule[]): TreeModel {
  if (!rules.length) return model;
  let children: Map<string, ProjectNode[]> | null = null;
  for (const [key, nodes] of model.children) {
    const nested = nestSiblings(nodes, rules);
    if (!nested) continue;
    children ??= new Map(model.children);
    children.set(key, nested.nodes);
    for (const [parent, kids] of nested.nested) children.set(parent, kids);
  }
  return children ? { ...model, children } : model;
}
