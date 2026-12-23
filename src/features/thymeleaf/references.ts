/**
 * References in Thymeleaf templates: fragment expressions (`~{fragments/nav :: menu}`, or the
 * bare form in `th:replace` / `th:insert` / `th:include`) and message expressions
 * (`#{home.title}`), in `th:*` / `data-th-*` attribute values and inline `[[…]]` / `[(…)]`.
 */

export type ThymeleafReference =
  | { kind: "template"; template: string; from: number; to: number }
  | { kind: "fragment"; template: string; fragment: string; from: number; to: number }
  | { kind: "message"; key: string; from: number; to: number };

const ATTRIBUTE = /\b(?:th:|data-th-)([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
/** Attributes whose whole value may be a fragment expression without `~{…}`. */
const FRAGMENT_ATTRIBUTES = new Set(["replace", "insert", "include", "substituteby"]);
const TEMPLATE_NAME = /^(?:[\w.-]+\/)*[\w.-]+$/;

interface Region {
  text: string;
  from: number;
  /** The value is a fragment expression even without `~{…}`. */
  fragment: boolean;
}

function scanInline(text: string, open: string, close: string, out: Region[]): void {
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf(open, i);
    if (start < 0) break;
    const end = text.indexOf(close, start + 2);
    if (end < 0) break;
    const nl = text.indexOf("\n", start + 2);
    const cr = text.indexOf("\r", start + 2);
    const lineEnd = nl < 0 ? (cr < 0 ? text.length : cr) : cr < 0 ? nl : Math.min(nl, cr);
    if (end >= lineEnd) {
      i = lineEnd + 1;
      continue;
    }
    out.push({ text: text.slice(start + 2, end), from: start + 2, fragment: false });
    i = end + 2;
  }
}

function regions(text: string): Region[] {
  const out: Region[] = [];
  for (const m of text.matchAll(ATTRIBUTE)) {
    const value = m[2] ?? m[3] ?? "";
    out.push({
      text: value,
      from: m.index + m[0].length - value.length - 1,
      fragment: FRAGMENT_ATTRIBUTES.has(m[1]!),
    });
  }
  scanInline(text, "[[", "]]", out);
  scanInline(text, "[(", ")]", out);
  return out;
}

/** The references of a fragment expression body (`template :: selector`) at `from`. */
function fragmentReferences(body: string, from: number): ThymeleafReference[] {
  const sep = body.indexOf("::");
  const left = sep < 0 ? body : body.slice(0, sep);
  const lead = left.length - left.trimStart().length;
  const name = left.trim();
  // `this` and an empty template name the current template.
  const template = name === "this" ? "" : name;
  if (template && !TEMPLATE_NAME.test(template)) return [];
  const out: ThymeleafReference[] = [];
  if (template) out.push({ kind: "template", template, from: from + lead, to: from + lead + name.length });
  if (sep >= 0) {
    const selector = /^\s*([\w-]+)/.exec(body.slice(sep + 2));
    if (selector) {
      const fragment = selector[1]!;
      const start = from + sep + 2 + selector[0].length - fragment.length;
      out.push({ kind: "fragment", template, fragment, from: start, to: start + fragment.length });
    }
  }
  return out;
}

/** Every reference in a template, in document order. */
export function thymeleafReferences(text: string, skipFallbacks = false): ThymeleafReference[] {
  const out: ThymeleafReference[] = [];
  for (const region of regions(text)) {
    let wrapped = false;
    for (const m of region.text.matchAll(/~\{([^}]*)\}(\s*\?:)?/g)) {
      wrapped = true;
      if (skipFallbacks && m[2]) continue;
      out.push(...fragmentReferences(m[1]!, region.from + m.index + 2));
    }
    if (!wrapped && region.fragment && !/[$*#@]\{/.test(region.text))
      out.push(...fragmentReferences(region.text, region.from));
    for (const m of region.text.matchAll(/#\{\s*([\w.-]+)/g)) {
      const key = m[1]!;
      const start = region.from + m.index + m[0].length - key.length;
      out.push({ kind: "message", key, from: start, to: start + key.length });
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

export function thymeleafReferenceAt(text: string, offset: number): ThymeleafReference | null {
  return thymeleafReferences(text).find((r) => r.from <= offset && offset < r.to) ?? null;
}

const escape = (s: string) => s.replace(/[-.]/g, "\\$&");

/** The offset of the `th:fragment` (else the `id`) defining `name`, or -1. */
export function fragmentDefinition(text: string, name: string): number {
  const fragment = new RegExp(`\\b(?:th:|data-th-)fragment\\s*=\\s*["']\\s*${escape(name)}\\s*[("']`).exec(text);
  if (fragment) return fragment.index + fragment[0].lastIndexOf(name);
  const id = new RegExp(`\\sid\\s*=\\s*["']${escape(name)}["']`).exec(text);
  return id ? id.index + id[0].lastIndexOf(name) : -1;
}

/** The offset of `key`'s definition in a `.properties` file, or -1. */
export function propertyDefinition(text: string, key: string): number {
  const m = new RegExp(`^[ \\t]*${escape(key)}[ \\t]*[=:\\s]`, "m").exec(`${text}\n`);
  return m ? m.index + m[0].indexOf(key) : -1;
}

/**
 * The folder template names resolve against: Spring Boot's `src/main/resources/templates`
 * above `path`, else the nearest `templates` folder. Paths use `/`.
 */
export function templatesRoot(path: string): string | null {
  const spring = path.lastIndexOf("/src/main/resources/templates/");
  if (spring >= 0) return path.slice(0, spring + "/src/main/resources/templates".length);
  const nearest = path.lastIndexOf("/templates/");
  return nearest >= 0 ? path.slice(0, nearest + "/templates".length) : null;
}

/** Whether the file named `file` belongs to the bundle `base` (`messages.properties`, `messages_zh_CN.properties`). */
export function inBundle(file: string, base: string): boolean {
  const name = base.slice(base.lastIndexOf("/") + 1);
  return file === `${name}.properties` || (file.startsWith(`${name}_`) && file.endsWith(".properties"));
}

/** Extensions Thymeleaf's resolver adds no `.html` suffix to (`ContentTypeUtils.hasRecognizedFileExtension`). */
const RECOGNIZED_EXTENSION = /\.(?:html?|xhtml|xml|rss|atom|js|json|css|txt)$/i;

/** The file a template name resolves to under the templates `root`. */
export function templatePath(root: string, template: string): string {
  return `${root}/${template}${RECOGNIZED_EXTENSION.test(template) ? "" : ".html"}`;
}

const SPRING_TEMPLATES = "/src/main/resources/templates/";
export interface ApplicationConfig {
  properties: string;
  yaml: string[];
}

function commentRanges(text: string): Array<readonly [number, number]> {
  const out: Array<readonly [number, number]> = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("<!--", i);
    if (start < 0) break;
    const end = text.indexOf("-->", start + 4);
    if (end < 0) break;
    out.push([start, end + 3]);
    i = end + 3;
  }
  return out;
}

/**
 * The dotted path and the text after `key:` of each block mapping entry of a YAML file, down to
 * four levels; an item of a block list comes with the path of its list, a `---` with an empty path.
 */
function* yamlEntries(document: string): Generator<{ path: string; value: string }> {
  const parents: { indent: number; key: string }[] = [];
  for (const raw of document.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line === "---" || line.startsWith("--- #")) {
      parents.length = 0;
      yield { path: "", value: "" };
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const item = /^-[ \t]+(.*)$/.exec(line);
    // A list may sit at the indent of its own key.
    const inside = (parent: { indent: number; key: string }) =>
      parent.indent < indent || (item !== null && parent.indent === indent && parent.key !== "");
    while (parents.length && !inside(parents[parents.length - 1]!)) parents.pop();
    const entry = /^([\w.-]+)[ \t]*:(.*)$/.exec(line);
    const key = item ? "" : (entry?.[1] ?? "");
    if (parents.length <= 3 && (item || key)) {
      const path = parents.map((parent) => parent.key);
      if (key) path.push(key);
      yield { path: path.join("."), value: (item?.[1] ?? entry?.[2] ?? "").trim() };
    }
    parents.push({ indent, key });
  }
}

/** A YAML scalar or one-line `[a, b]` without its quotes and trailing comment; list items are joined with `,`. */
function yamlScalar(value: string): string {
  const list = /^\[([^\]]*)\]/.exec(value);
  if (list)
    return list[1]!
      .split(",")
      .map((item) => yamlScalar(item.trim()))
      .join(",");
  const quoted = /^(?:"([^"]*)"|'([^']*)')/.exec(value);
  return quoted ? (quoted[1] ?? quoted[2]!) : value.replace(/(?:^|[ \t]+)#.*$/, "");
}

/**
 * The message bundles (`messages`, `i18n/messages`) of Spring's `spring.messages.basename`
 * in the application config; `messages` when it is not set.
 */
export function messageBasenames({ properties, yaml }: ApplicationConfig): string[] {
  const property = /^[ \t]*spring\.messages\.basename[ \t]*[=:][ \t]*((?:.*\\\r?\n)*.*)$/m.exec(properties);
  let value = (property?.[1] ?? "")
    .replace(/\\\r?\n[ \t]*/g, "")
    .trim()
    .replace(/^["']|["']$/g, "");
  for (const document of yaml) {
    if (value) break;
    const items: string[] = [];
    for (const entry of yamlEntries(document)) {
      if (entry.path === "spring.messages.basename") items.push(yamlScalar(entry.value));
      else if (items.some(Boolean)) break;
    }
    value = items.filter(Boolean).join(",");
  }
  const bases = value.split(",").map((b) =>
    b
      .trim()
      .replace(/^classpath\*?:\/?/, "")
      .replace(/\./g, "/"),
  );
  return value ? bases.filter(Boolean) : ["messages"];
}

function customTemplateLocation({ properties, yaml }: ApplicationConfig): boolean {
  if (/^[ \t]*spring\.thymeleaf\.(?:prefix|suffix)(?:[ \t=:\r]|$)/m.test(properties)) return true;
  return yaml.some((document) => {
    for (const { path } of yamlEntries(document))
      if (path === "spring.thymeleaf.prefix" || path === "spring.thymeleaf.suffix") return true;
    return false;
  });
}

/** Whether `text` has a fragment `name` selects: `th:fragment`, `th:ref`, `id` or an element named so. */
function definesFragment(text: string, name: string): boolean {
  return (
    fragmentDefinition(text, name) >= 0 ||
    new RegExp(`\\b(?:th:|data-th-)ref\\s*=\\s*["']\\s*${escape(name)}\\s*["']`).test(text) ||
    new RegExp(`<${escape(name)}[\\s>/]`, "i").test(text)
  );
}

/**
 * The template and fragment references in the template `text` at `path` that name no template, or
 * a fragment the named template lacks; `read` gives a file's text, `null` when it does not exist.
 * Only where names resolve as Spring Boot's defaults resolve them (`templates/<name>.html`, no
 * `spring.thymeleaf.prefix` / `suffix` in the application config): elsewhere nothing is reported. A missing
 * template is reported only in the project's own `src/main/resources/templates`: a nested module
 * may get templates from another module or a jar.
 */
export async function unresolvedThymeleafReferences(
  path: string,
  text: string,
  readApplication: () => Promise<ApplicationConfig>,
  projectRoot: string | null,
  read: (path: string) => Promise<string | null>,
): Promise<Array<Exclude<ThymeleafReference, { kind: "message" }>>> {
  const spring = path.lastIndexOf(SPRING_TEMPLATES);
  if (spring < 0) return [];
  const root = path.slice(0, spring + SPRING_TEMPLATES.length - 1);
  const ownModule =
    projectRoot !== null && root === `${projectRoot.replace(/\/$/, "")}${SPRING_TEMPLATES.slice(0, -1)}`;
  const candidates = thymeleafReferences(text, true).filter((ref) => ref.kind !== "message");
  if (!candidates.length || customTemplateLocation(await readApplication())) return [];
  const comments = commentRanges(text);
  const refs = candidates.filter(
    (ref) =>
      ref.template !== "_" &&
      !ref.template.split("/").some((s) => s === "." || s === "..") &&
      !comments.some(([from, to]) => from <= ref.from && ref.from < to),
  );
  const names = [...new Set(refs.map((ref) => ref.template).filter(Boolean))];
  // The edited template itself is checked against its unsaved text.
  const texts = await Promise.all(
    names.map((name) => (templatePath(root, name) === path ? text : read(templatePath(root, name)))),
  );
  const target = new Map<string, string | null>(names.map((name, i) => [name, texts[i] ?? null]));
  target.set("", text);
  return refs.filter((ref) => {
    const body = target.get(ref.template) ?? null;
    return body === null
      ? ref.kind === "template" && ownModule
      : ref.kind === "fragment" && !definesFragment(body, ref.fragment);
  });
}
