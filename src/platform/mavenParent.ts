/** The parent POM of a new Maven module: the choices, and the edits of both POMs. */
import type { BuildModel } from "./ipc";
import { ipcPath, isSameOrInside } from "./paths";

export interface MavenParentOption {
  /** Absolute path of the parent POM, `/`-separated. */
  value: string;
  label: string;
  groupId: string;
  artifactId: string;
  version: string;
  packaging: string;
}

const dirOf = (pom: string) => pom.slice(0, pom.lastIndexOf("/"));

/** The Maven projects a new module of project `root` can have as its parent. */
export function mavenParentOptions(model: BuildModel | null | undefined, root: string): MavenParentOption[] {
  const base = ipcPath(root).replace(/\/+$/, "");
  return (model?.maven?.projects ?? []).map((p) => {
    const name = p.displayName?.trim() || p.artifactId;
    return {
      value: `${base}/${p.pom}`,
      label: p.dir ? `${name} (${p.dir})` : name,
      groupId: p.groupId,
      artifactId: p.artifactId,
      version: p.version,
      packaging: p.packaging,
    };
  });
}

/** The aggregator nearest to `directory`, where the wizard was opened; `""` when none is above it. */
export function defaultMavenParent(options: readonly MavenParentOption[], directory: string): string {
  const above = options.filter((o) => o.packaging === "pom" && isSameOrInside(ipcPath(directory), dirOf(o.value)));
  return above.sort((a, b) => b.value.length - a.value.length)[0]?.value ?? "";
}

/** The folder a module of `parent` is created in. */
export function mavenParentDir(parent: MavenParentOption): string {
  return dirOf(parent.value);
}

interface Element {
  name: string;
  from: number;
  to: number;
  /** The content; empty at `from` for `<name/>`. */
  innerFrom: number;
  innerTo: number;
}

/** The direct children of the element whose content is `text[from, to)`. */
function children(text: string, from: number, to: number): Element[] {
  const found: Element[] = [];
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<(\/?)([\w.:-]+)[^>]*?(\/?)>/g;
  token.lastIndex = from;
  let depth = 0;
  let open: Element | null = null;
  for (let m = token.exec(text); m && m.index < to; m = token.exec(text)) {
    const name = m[2];
    if (!name) continue;
    const end = m.index + m[0].length;
    if (m[1]) {
      depth--;
      if (depth === 0 && open) found.push({ ...open, innerTo: m.index, to: end });
      if (depth < 0) break;
    } else if (m[3]) {
      if (depth === 0) found.push({ name, from: m.index, to: end, innerFrom: end, innerTo: end });
    } else if (depth++ === 0) open = { name, from: m.index, to: end, innerFrom: end, innerTo: end };
  }
  return found;
}

/** The elements of `<project>`, and where its content ends. */
function project(text: string): { elements: Element[]; end: number } {
  const root = children(text, 0, text.length).find((e) => e.name === "project");
  if (!root || root.innerFrom === root.to) throw new Error("The POM has no <project> element");
  return { elements: children(text, root.innerFrom, root.innerTo), end: root.innerTo };
}

const escapeXml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** `text` with `lines` as their own lines after `at`, the end of a line's content. */
function insertAfter(text: string, at: number, lines: string[]): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  return text.slice(0, at) + lines.map((line) => newline + line).join("") + text.slice(at);
}

/** The white space before `at` on its line. */
function indentAt(text: string, at: number): string {
  return /[ \t]*$/.exec(text.slice(0, at))![0];
}

/** Where the content before `at` ends, without the white space in front of a closing tag. */
const contentEnd = (text: string, at: number) => text.slice(0, at).trimEnd().length;

/** Maven accepts both a module directory and the path to its POM. Keep leading / and .. significant. */
function modulePath(path: string): string {
  return path
    .split("/")
    .filter((part, i) => part !== "." && (part !== "" || i === 0))
    .join("/");
}

/** The parent's POM with `module` listed and `pom` packaging, which Maven requires of a parent. */
export function withMavenModule(text: string, module: string): string {
  const { elements } = project(text);
  const indent = elements[0] ? indentAt(text, elements[0].from) : "    ";
  const packaging = elements.find((e) => e.name === "packaging");
  let out = text;
  if (!packaging) {
    const before = elements.filter((e) =>
      ["modelVersion", "parent", "groupId", "artifactId", "version"].includes(e.name),
    );
    const last = before.at(-1);
    if (last) out = insertAfter(out, last.to, [`${indent}<packaging>pom</packaging>`]);
  } else if (out.slice(packaging.innerFrom, packaging.innerTo).trim() !== "pom")
    out = `${out.slice(0, packaging.from)}<packaging>pom</packaging>${out.slice(packaging.to)}`;

  const { elements: current, end } = project(out);
  const modules = current.find((e) => e.name === "modules");
  const escaped = escapeXml(module);
  const entry = `<module>${escaped}</module>`;
  if (!modules)
    return insertAfter(out, contentEnd(out, end), [
      `${indent}<modules>`,
      `${indent}${indent}${entry}`,
      `${indent}</modules>`,
    ]);
  const listed = children(out, modules.innerFrom, modules.innerTo);
  const dir = modulePath(module);
  for (const e of listed) {
    const raw = out.slice(e.innerFrom, e.innerTo);
    const value = /[<&]/.test(raw)
      ? new DOMParser().parseFromString(out.slice(e.from, e.to), "application/xml").documentElement.textContent
      : raw;
    const path = modulePath(value.trim());
    if (path === dir || path === `${dir}/pom.xml`) return out;
  }
  if (modules.innerFrom === modules.to) {
    const newline = out.includes("\r\n") ? "\r\n" : "\n";
    const block = [`<modules>`, `${indent}${indent}${entry}`, `${indent}</modules>`].join(newline);
    return out.slice(0, modules.from) + block + out.slice(modules.to);
  }
  const last = listed.at(-1);
  const entryIndent = last ? indentAt(out, last.from) : `${indent}${indent}`;
  return insertAfter(out, contentEnd(out, modules.innerTo), [`${entryIndent}${entry}`]);
}

/** The module's POM with `parent` as its parent, inheriting the group and version they share. */
export function withMavenParent(text: string, parent: MavenParentOption, relativePath: string): string {
  const { elements } = project(text);
  const indent = elements[0] ? indentAt(text, elements[0].from) : "    ";
  const tag = (name: string, value: string) => `${indent}${indent}<${name}>${escapeXml(value)}</${name}>`;
  const block = [
    `${indent}<parent>`,
    tag("groupId", parent.groupId),
    tag("artifactId", parent.artifactId),
    tag("version", parent.version),
    // Maven looks at `../pom.xml` by itself.
    ...(relativePath === "../pom.xml" ? [] : [tag("relativePath", relativePath)]),
    `${indent}</parent>`,
  ];
  const inherited = elements.filter((e) => {
    const value = text.slice(e.innerFrom, e.innerTo).trim();
    if (e.name === "groupId") return value === parent.groupId;
    if (e.name === "version") return value === parent.version;
    return e.name === "parent";
  });
  let out = text;
  for (const e of inherited.reverse()) out = out.slice(0, contentEnd(out, e.from)) + out.slice(e.to);
  const model = project(out).elements.find((e) => e.name === "modelVersion");
  const at = model?.to ?? children(out, 0, out.length).find((e) => e.name === "project")!.innerFrom;
  return insertAfter(out, at, block);
}

/** The path from folder `from` to `to`, both absolute. */
export function relativeMavenPath(from: string, to: string): string {
  const [a, b] = [from, to].map((path) => ipcPath(path).split("/").filter(Boolean)) as [string[], string[]];
  let common = 0;
  while (common < a.length && common < b.length && a[common] === b[common]) common++;
  return [...a.slice(common).map(() => ".."), ...b.slice(common)].join("/");
}
