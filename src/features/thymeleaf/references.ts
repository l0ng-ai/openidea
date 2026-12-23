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
const TEMPLATE_NAME = /^\/?(?:[\w.-]+\/)*[\w.-]+$/;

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

/** Where Spring's template resolver looks: a template's path is `prefix`, its name and `suffix`. */
export interface TemplateLocation {
  prefix: string;
  suffix: string;
}

/** The file a template name resolves to in `location`. */
export function templatePath({ prefix, suffix }: TemplateLocation, template: string): string {
  const name = prefix.endsWith("/") ? template.replace(/^\//, "") : template;
  return `${prefix}${name}${RECOGNIZED_EXTENSION.test(name) ? "" : suffix}`;
}

const RESOURCES = "/src/main/resources";

/** The classpath folder `path` belongs to: `src/main/resources`, else the one with the nearest `templates` folder. */
export function resourcesRoot(path: string): string | null {
  const spring = path.lastIndexOf(`${RESOURCES}/`);
  if (spring >= 0) return path.slice(0, spring + RESOURCES.length);
  const templates = templatesRoot(path);
  return templates && templates.slice(0, templates.lastIndexOf("/"));
}

export interface ApplicationConfig {
  properties: string;
  yaml: string[];
  /** The texts of the `application-<profile>` files. */
  profiles?: { properties: string; yaml: string[] };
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

/** The values `key` is given in a `.properties` file, continuation lines joined. */
function propertyValues(properties: string, key: string): string[] {
  const entry = new RegExp(`^[ \\t]*${escape(key)}(?:[ \\t]*[=:]|[ \\t]|$)((?:.*\\\\\\r?\\n)*.*)$`, "gm");
  return [...properties.matchAll(entry)].map((m) => m[1]!.replace(/\\\r?\n[ \t]*/g, "").trim());
}

/**
 * The message bundles (`messages`, `i18n/messages`) of Spring's `spring.messages.basename`
 * in the application config; `messages` when it is not set.
 */
export function messageBasenames({ properties, yaml }: ApplicationConfig): string[] {
  let value = (propertyValues(properties, "spring.messages.basename")[0] ?? "").replace(/^["']|["']$/g, "");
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

/** The distinct values the application config gives `key`: those of `.properties` first, its last one, which wins, before the others. */
function configValues({ properties, yaml }: ApplicationConfig, key: string): string[] {
  const values = propertyValues(properties, key)
    .map((value) => value.replace(/\\(.)/g, "$1"))
    .reverse();
  for (const document of yaml)
    for (const entry of yamlEntries(document)) if (entry.path === key) values.push(yamlScalar(entry.value));
  return [...new Set(values)];
}

/** The folder (and start of the file name) a `classpath:` prefix names; `null` for `file:`, placeholders and the like. */
function classpathPrefix(resources: string, prefix: string): string | null {
  const path = /^classpath:\/*((?:[\w.-]+\/+)*[\w.-]*)$/.exec(prefix)?.[1];
  return path === undefined || path.split("/").includes("..") ? null : `${resources}/${path.replace(/\/+/g, "/")}`;
}

/**
 * The places `spring.thymeleaf.prefix` and `suffix` of the application config put templates in,
 * Spring Boot's defaults for what is not set, then those of its profiles. `certain` when the first
 * is the only one to check references against: the config has no value that is not understood, no
 * second one, and none that a profile may replace.
 */
export function templateLocations(
  resources: string,
  config: ApplicationConfig,
): { locations: TemplateLocation[]; certain: boolean } {
  const settings = (key: string, initial: string) => {
    const base = configValues(config, key);
    const profiles = config.profiles ? configValues(config.profiles, key) : [];
    return { base, profiles, all: [...new Set([...(base.length ? base : [initial]), ...profiles])] };
  };
  const prefix = settings("spring.thymeleaf.prefix", "classpath:/templates/");
  const suffix = settings("spring.thymeleaf.suffix", ".html");
  const resolve = (value: string, end: string): TemplateLocation[] => {
    const start = classpathPrefix(resources, value);
    return start !== null && /^[\w.-]*$/.test(end) ? [{ prefix: start, suffix: end }] : [];
  };
  const locations = prefix.all.flatMap((value) => suffix.all.flatMap((end) => resolve(value, end)));
  const replaced =
    prefix.profiles.length + suffix.profiles.length > 0 ||
    /^[#!]---[ \t]*$/m.test(config.properties) ||
    config.yaml.some((text) => /\n---(?:\s|$)/.test(text));
  const set = prefix.base.length + suffix.base.length > 0;
  return {
    locations,
    certain:
      prefix.base.length <= 1 &&
      suffix.base.length <= 1 &&
      resolve(prefix.all[0]!, suffix.all[0]!).length > 0 &&
      !(set && replaced),
  };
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
 * Only in the folder the application config makes Spring load templates from: elsewhere, and when
 * that folder is not certain, nothing is reported. A missing template is reported only in the
 * project's own `src/main/resources`: a nested module may get templates from another module or a jar.
 */
export async function unresolvedThymeleafReferences(
  path: string,
  text: string,
  readApplication: () => Promise<ApplicationConfig>,
  projectRoot: string | null,
  read: (path: string) => Promise<string | null>,
): Promise<Array<Exclude<ThymeleafReference, { kind: "message" }>>> {
  const spring = path.lastIndexOf(`${RESOURCES}/`);
  if (spring < 0) return [];
  const resources = path.slice(0, spring + RESOURCES.length);
  const ownModule = projectRoot !== null && resources === `${projectRoot.replace(/\/$/, "")}${RESOURCES}`;
  const candidates = thymeleafReferences(text, true).filter((ref) => ref.kind !== "message");
  if (!candidates.length) return [];
  const { locations, certain } = templateLocations(resources, await readApplication());
  const location = locations[0];
  if (!certain || !location || !path.startsWith(location.prefix)) return [];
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
    names.map((name) => {
      const file = templatePath(location, name);
      return file === path ? text : read(file);
    }),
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
