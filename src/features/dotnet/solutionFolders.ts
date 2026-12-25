/**
 * Solution folder edits (#13578) on the text of a `.sln` or `.slnx`: the `dotnet` CLI can neither
 * create an empty folder nor rename one. Text in, text out; lines end with `\n`. Everything the edit
 * doesn't concern stays as written.
 */
import { SOLUTION_FOLDER_TYPE } from "@/platform/dotnet";

/** Characters Visual Studio refuses in the name of a solution folder. */
export const INVALID_NAME_CHARS = '/ ? : & \\ * " < > | # %';
const INVALID_NAME = /[/?:&\\*"<>|#%\p{Cc}]/u;

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const startsWith = (path: string[], prefix: string[]) =>
  path.length >= prefix.length && prefix.every((name, i) => path[i] === name);
const samePath = (a: string[], b: string[]) => a.length === b.length && startsWith(a, b);

/** The names of the folders directly in `parent` (`[]`: the solution's top level). */
export function childFolders(folders: readonly { path: string[] }[], parent: string[]): string[] {
  return [
    ...new Set(
      folders
        .filter(({ path }) => path.length > parent.length && startsWith(path, parent))
        .map(({ path }) => path[parent.length]!),
    ),
  ];
}

export type NameProblem = "empty" | "characters" | "taken";

/** What is wrong with `name` for a folder among `siblings`, or null. */
export function nameProblem(name: string, siblings: readonly string[]): NameProblem | null {
  if (!name.trim()) return "empty";
  if (INVALID_NAME.test(name)) return "characters";
  return siblings.some((other) => sameName(other, name)) ? "taken" : null;
}

/** The subfolder of `path` that can't move up because its parent has another folder of that name. */
export function moveUpConflict(folders: readonly { path: string[] }[], path: string[]): string | undefined {
  const siblings = childFolders(folders, path.slice(0, -1)).filter((name) => name !== path.at(-1));
  return childFolders(folders, path).find((name) => siblings.some((other) => sameName(other, name)));
}

export class SolutionFolderMissing extends Error {}

export function addSolutionFolder(text: string, xml: boolean, parent: string[], name: string): string {
  return xml ? addXml(text, [...parent, name]) : addSln(text, parent, name);
}
export function renameSolutionFolder(text: string, xml: boolean, path: string[], name: string): string {
  if (xml) {
    const renamed = [...path.slice(0, -1), name];
    return rewriteXmlNames(text, (own) =>
      startsWith(own, path) ? [...renamed, ...own.slice(path.length)] : undefined,
    );
  }
  const sln = parseSln(text);
  const lines = [...sln.lines];
  for (const guid of guidsOf(sln, path)) {
    const { start } = sln.entries.get(guid)!;
    lines[start] = lines[start]!.replace(HEAD, (_line, type: string, _name, _path, id: string) =>
      folderHead(type, name, id),
    );
  }
  return lines.join("\n");
}
/**
 * Takes the folder out of the solution; its projects, subfolders and solution items go to its
 * parent. The top level of a solution has no solution items, so there they leave the solution.
 */
export function removeSolutionFolder(text: string, xml: boolean, path: string[]): string {
  return xml ? removeXml(text, path) : removeSln(text, path);
}

// .sln

const HEAD = /Project\("\{([^}]+)\}"\)\s*=\s*"([^"]*)",\s*"([^"]*)",\s*"\{([^}]+)\}"/;
const NESTED = /^\s*\{([^}]+)\}\s*=\s*\{([^}]+)\}\s*$/;
const folderHead = (type: string, name: string, guid: string) =>
  `Project("{${type}}") = "${name}", "${name}", "{${guid}}"`;

interface SlnEntry {
  folder: boolean;
  name: string;
  /** First and last line, `EndProject` included. */
  start: number;
  end: number;
  /** The lines of its `SolutionItems` section, without the section's own. */
  items: string[];
  itemsEnd?: number;
}
interface Sln {
  lines: string[];
  entries: Map<string, SlnEntry>;
  parent: Map<string, string>;
  nestedEnd?: number;
}

function parseSln(text: string): Sln {
  const lines = text.split("\n");
  const sln: Sln = { lines, entries: new Map(), parent: new Map() };
  let current: SlnEntry | undefined;
  let section: "items" | "nested" | "" = "";
  lines.forEach((raw, i) => {
    const line = raw.trim();
    const head = line.startsWith("Project(") ? HEAD.exec(line) : null;
    if (head) {
      current = {
        folder: head[1]!.toUpperCase() === SOLUTION_FOLDER_TYPE,
        name: head[2]!,
        start: i,
        end: i,
        items: [],
      };
      sln.entries.set(head[4]!.toUpperCase(), current);
    } else if (line === "EndProject") {
      if (current) current.end = i;
      current = undefined;
    } else if (line.startsWith("ProjectSection(SolutionItems)")) section = "items";
    else if (line === "EndProjectSection") {
      if (section === "items" && current) current.itemsEnd = i;
      section = "";
    } else if (line.startsWith("GlobalSection(NestedProjects)")) section = "nested";
    else if (line === "EndGlobalSection") {
      if (section === "nested") sln.nestedEnd = i;
      section = "";
    } else if (section === "items") current?.items.push(raw);
    else if (section === "nested") {
      const pair = NESTED.exec(line);
      if (pair) sln.parent.set(pair[1]!.toUpperCase(), pair[2]!.toUpperCase());
    }
  });
  return sln;
}

function pathOf(sln: Sln, guid: string): string[] {
  const names: string[] = [];
  for (let at: string | undefined = guid, hops = 0; at && hops <= 64; at = sln.parent.get(at), hops++)
    names.unshift(sln.entries.get(at)?.name ?? "");
  return names;
}

/** The folders at `path`; more than one when the file has two of the same name on one level. */
function guidsOf(sln: Sln, path: string[]): string[] {
  const guids = [...sln.entries].filter(([guid, e]) => e.folder && samePath(pathOf(sln, guid), path)).map(([g]) => g);
  if (!guids.length) throw new SolutionFolderMissing(path.join("/"));
  return guids;
}

function addSln(text: string, parent: string[], name: string): string {
  const sln = parseSln(text);
  const up = parent.length ? guidsOf(sln, parent)[0]! : undefined;
  const guid = crypto.randomUUID().toUpperCase();
  const { lines } = sln;
  // From the bottom up, so the line numbers above stay valid.
  if (up) {
    const pair = `\t\t{${guid}} = {${up}}`;
    if (sln.nestedEnd !== undefined) lines.splice(sln.nestedEnd, 0, pair);
    else {
      const section = ["\tGlobalSection(NestedProjects) = preSolution", pair, "\tEndGlobalSection"];
      const end = lines.findIndex((l) => l.trim() === "EndGlobal");
      if (end >= 0) lines.splice(end, 0, ...section);
      else lines.splice(endOfText(lines), 0, "Global", ...section, "EndGlobal");
    }
  }
  const last = Math.max(-1, ...[...sln.entries.values()].map((e) => e.end));
  const global = lines.findIndex((l) => l.trim() === "Global");
  const at = last >= 0 ? last + 1 : global >= 0 ? global : endOfText(lines);
  lines.splice(at, 0, folderHead(SOLUTION_FOLDER_TYPE, name, guid), "EndProject");
  return lines.join("\n");
}
/** Before the empty line a final line break leaves. */
const endOfText = (lines: string[]) => (lines.at(-1) === "" ? lines.length - 1 : lines.length);

function removeSln(text: string, path: string[]): string {
  const sln = parseSln(text);
  const gone = new Set(guidsOf(sln, path));
  const items = [...gone].flatMap((guid) => sln.entries.get(guid)!.items);
  const up = sln.parent.get([...gone][0]!);
  const target = up ? sln.entries.get(up) : undefined;
  const out: string[] = [];
  let nested = false;
  sln.lines.forEach((raw, i) => {
    const line = raw.trim();
    if ([...gone].some((guid) => i >= sln.entries.get(guid)!.start && i <= sln.entries.get(guid)!.end)) return;
    if (line.startsWith("GlobalSection(NestedProjects)")) nested = true;
    else if (line === "EndGlobalSection") nested = false;
    const pair = nested ? NESTED.exec(line) : null;
    if (pair && gone.has(pair[1]!.toUpperCase())) return;
    if (pair && gone.has(pair[2]!.toUpperCase())) {
      const parent = sln.parent.get(pair[2]!.toUpperCase());
      if (parent) out.push(`\t\t{${pair[1]}} = {${parent}}`);
      return;
    }
    if (target && items.length) {
      if (i === target.itemsEnd) out.push(...items.filter((item) => !hasItem(target, item)));
      else if (i === target.end && target.itemsEnd === undefined)
        out.push("\tProjectSection(SolutionItems) = preProject", ...items, "\tEndProjectSection");
    }
    out.push(raw);
  });
  return out.join("\n");
}
const itemPath = (line: string) => line.split("=")[0]!.trim().toLowerCase();
const hasItem = (entry: SlnEntry, item: string) => entry.items.some((own) => itemPath(own) === itemPath(item));

// .slnx

interface XmlElement {
  tag: string;
  start: number;
  /** End of the start tag. */
  openEnd: number;
  /** Start of the end tag; `openEnd` for a self-closing element. */
  closeStart: number;
  end: number;
  selfClosing: boolean;
  children: XmlElement[];
}

const MARKUP =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;

function parseXml(text: string): XmlElement {
  const root: XmlElement = {
    tag: "",
    start: 0,
    openEnd: 0,
    closeStart: text.length,
    end: text.length,
    selfClosing: false,
    children: [],
  };
  const stack = [root];
  for (const m of text.matchAll(MARKUP)) {
    const tag = m[2];
    if (!tag) continue;
    const end = m.index + m[0].length;
    if (m[1]) {
      const open = stack.length > 1 ? stack.pop()! : root;
      open.closeStart = m.index;
      open.end = end;
      continue;
    }
    const element: XmlElement = {
      tag,
      start: m.index,
      openEnd: end,
      closeStart: end,
      end,
      selfClosing: !!m[4],
      children: [],
    };
    stack.at(-1)!.children.push(element);
    if (!element.selfClosing) stack.push(element);
  }
  const solution = root.children.find((e) => e.tag === "Solution");
  if (!solution) throw new Error("No <Solution> element");
  return solution;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, dec?: string, name?: string) =>
    hex || dec ? String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)) : (ENTITIES[name!] ?? all),
  );
const escapeXml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const NAME = /(\sName\s*=\s*)("[^"]*"|'[^']*')/;
const folderName = (path: string[]) => escapeXml(`/${path.join("/")}/`);

function folderPath(text: string, element: XmlElement): string[] {
  const value = NAME.exec(text.slice(element.start, element.openEnd))?.[2] ?? "";
  return unescapeXml(value.slice(1, -1)).split("/").filter(Boolean);
}
const xmlFolders = (text: string, solution: XmlElement) =>
  solution.children.filter((e) => e.tag === "Folder").map((element) => ({ element, path: folderPath(text, element) }));

/** Gives the folders the path `next` returns for theirs; undefined keeps it. */
function rewriteXmlNames(text: string, next: (path: string[]) => string[] | undefined): string {
  let out = text;
  let found = false;
  for (const { element, path } of xmlFolders(text, parseXml(text)).reverse()) {
    const to = next(path);
    if (!to) continue;
    found = true;
    const open = text
      .slice(element.start, element.openEnd)
      .replace(NAME, (_all, before: string) => `${before}"${folderName(to)}"`);
    out = out.slice(0, element.start) + open + out.slice(element.openEnd);
  }
  if (!found) throw new SolutionFolderMissing();
  return out;
}

/** The white space before `at` on its line, or null when something else is on it. */
function indentAt(text: string, at: number): string | null {
  const indent = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
  return /^[ \t]*$/.test(indent) ? indent : null;
}

function addXml(text: string, path: string[]): string {
  const solution = parseXml(text);
  const folder = `<Folder Name="${folderName(path)}" />`;
  const outer = indentAt(text, solution.start) ?? "";
  if (solution.selfClosing) {
    const open = text.slice(solution.start, solution.end).replace(/\s*\/>$/, ">");
    return `${text.slice(0, solution.start)}${open}\n${outer}  ${folder}\n${outer}</Solution>${text.slice(solution.end)}`;
  }
  const { children } = solution;
  // After the folders, or where the CLI starts them: after the configurations, before the projects.
  const after = children.findLast((e) => e.tag === "Folder") ?? children.find((e) => e.tag === "Configurations");
  const indent = (children[0] && indentAt(text, children[0].start)) ?? `${outer}  `;
  const at = after?.end ?? solution.openEnd;
  const closing = !children.length && !text.slice(at, solution.closeStart).includes("\n") ? `\n${outer}` : "";
  return `${text.slice(0, at)}\n${indent}${folder}${closing}${text.slice(at)}`;
}

/** From the line break before the element, if nothing else is on its line, to its end. */
function withIndent(text: string, element: XmlElement): number {
  const indent = indentAt(text, element.start);
  if (indent === null) return element.start;
  return Math.max(0, element.start - indent.length - 1);
}

function removeXml(text: string, path: string[]): string {
  const parent = path.slice(0, -1);
  // The folder's own element first: its content goes to the parent, then its subfolders lose its name.
  const folders = xmlFolders(text, parseXml(text));
  const own = folders.find((f) => samePath(f.path, path));
  const up = folders.find((f) => samePath(f.path, parent));
  let out = text;
  let done = false;
  if (own && !(parent.length && !up)) {
    const { element } = own;
    const cut: [from: number, to: number, insert: string][] = [[withIndent(text, element), element.end, ""]];
    // Only a folder can hold solution items.
    const moved = element.children.filter((e) => parent.length || e.tag !== "File");
    if (moved.length) {
      const content = moved.map((e) => text.slice(withIndent(text, e), e.end)).join("");
      if (!up) {
        const [inner, outer] = [indentAt(text, moved[0]!.start), indentAt(text, element.start)];
        cut[0]![2] = inner && outer !== null ? content.replaceAll(`\n${inner}`, `\n${outer}`) : content;
      } else if (up.element.selfClosing) {
        const open = text.slice(up.element.start, up.element.end).replace(/\s*\/>$/, ">");
        cut.push([
          up.element.start,
          up.element.end,
          `${open}${content}\n${indentAt(text, up.element.start) ?? ""}</Folder>`,
        ]);
      } else {
        const last = up.element.children.at(-1)?.end ?? up.element.openEnd;
        cut.push([last, last, content]);
      }
    }
    for (const [from, to, insert] of cut.sort((a, b) => b[0] - a[0])) out = out.slice(0, from) + insert + out.slice(to);
    done = true;
  }
  const shorten = (p: string[]) => (startsWith(p, path) ? [...parent, ...p.slice(path.length)] : undefined);
  // Without an element of its own, the parent takes over this one, with everything in it.
  if (done && !xmlFolders(out, parseXml(out)).some((f) => startsWith(f.path, path))) return out;
  return rewriteXmlNames(out, shorten);
}

/** The one replacement that turns `before` into `after`, as offsets in `before`. */
export function replacement(before: string, after: string): { from: number; to: number; insert: string } {
  let from = 0;
  while (from < before.length && before[from] === after[from]) from++;
  let end = 0;
  while (end < before.length - from && end < after.length - from && before.at(-1 - end) === after.at(-1 - end)) end++;
  return { from, to: before.length - end, insert: after.slice(from, after.length - end) };
}
