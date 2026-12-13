/**
 * Configurable file nesting in the default Project view (IDEA's "File Nesting…").
 * Within one directory a file nests under another when stripping a rule's
 * suffixes leaves the same name (`handler.go` ← `handler_test.go`). Off by
 * default; the switch and rules persist in localStorage.
 */
import { create } from "zustand";
import type { ProjectNode, TreeModel } from "./model";

export interface FileNestingRule {
  /** Suffix of the parent file's name (`handler.go`). */
  parent: string;
  /** Suffix of the nested child's name (`handler_test.go`). */
  child: string;
}

export interface FileNestingConfig {
  enabled: boolean;
  rules: readonly FileNestingRule[];
}

export const DEFAULT_FILE_NESTING_RULES: readonly FileNestingRule[] = [
  { parent: ".go", child: "_test.go" },
  { parent: ".tsx", child: ".test.tsx" },
  { parent: ".css", child: ".css.map" },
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

const nestable = (node: ProjectNode) =>
  !node.dir && !node.archivePath && !node.placeholder && !node.group && !node.member;

export interface NestedSiblings {
  /** The directory's rows with nested children taken out (original order kept). */
  nodes: ProjectNode[];
  /** Children nested under a parent file, by its key. */
  nested: ReadonlyMap<string, ProjectNode[]>;
}

/**
 * Applies the rules to one directory's rows: each file nests under the first
 * eligible parent of the first rule whose suffixes leave matching stems. A file
 * nested under a parent never becomes a parent itself, so nesting stays one
 * level deep and every file appears once. Null when nothing nests.
 */
export function nestSiblings(nodes: readonly ProjectNode[], rules: readonly FileNestingRule[]): NestedSiblings | null {
  const files = nodes.filter(nestable);
  if (!files.length || !rules.length) return null;
  const parentOf = new Map<ProjectNode, ProjectNode>();
  const childrenOf = new Map<ProjectNode, ProjectNode[]>();
  for (const rule of rules) {
    for (const child of files) {
      if (parentOf.has(child)) continue;
      const stem = stemOf(child.label, rule.child);
      if (stem === null) continue;
      for (const parent of files) {
        if (parent === child || parentOf.has(parent) || parent.key === child.key) continue;
        if (stemOf(parent.label, rule.parent) !== stem) continue;
        parentOf.set(child, parent);
        const kids = childrenOf.get(parent);
        childrenOf.set(parent, kids ? [...kids, child] : [child]);
        break;
      }
    }
  }
  if (!childrenOf.size) return null;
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
