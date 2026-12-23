/**
 * Rails' file conventions for Navigate › Related Symbol: a controller (and the action at the
 * caret) with its views, helper and model; a view with its controller action; a model with its
 * controller and migrations.
 */

export interface RailsFs {
  /** The file names in `dir`, or null when it doesn't exist. */
  list(dir: string): Promise<string[] | null>;
  read(path: string): Promise<string | null>;
}

export type RailsGroup = "view" | "controller" | "helper" | "model" | "migration";

export interface RailsTarget {
  path: string;
  group: RailsGroup;
  line?: number;
  label?: string;
}

type RailsFile =
  | { kind: "controller"; root: string; resource: string }
  | { kind: "helper"; root: string; resource: string }
  | { kind: "view"; root: string; resource: string; file: string }
  | { kind: "model"; root: string; model: string };

/** ActiveSupport's default plural rules, first match wins. */
const PLURALS: [RegExp, string][] = [
  [/\b(equipment|information|rice|money|species|series|fish|sheep|jeans|police)$/, "$1"],
  [/(p)(?:erson|eople)$/, "$1eople"],
  [/(m)[ae]n$/, "$1en"],
  [/(child)(?:ren)?$/, "$1ren"],
  [/(quiz)$/, "$1zes"],
  [/^(ox)(?:en)?$/, "$1en"],
  [/^([ml])(?:ouse|ice)$/, "$1ice"],
  [/(matr|vert|ind)(?:ix|ex)$/, "$1ices"],
  [/(x|ch|ss|sh)$/, "$1es"],
  [/([^aeiouy]|qu)y$/, "$1ies"],
  [/([^f])fe$/, "$1ves"],
  [/([lr])f$/, "$1ves"],
  [/sis$/, "ses"],
  [/([ti])(?:um|a)$/, "$1a"],
  [/(buffal|tomat)o$/, "$1oes"],
  [/(bus|alias|status)$/, "$1es"],
  [/(octop|vir)(?:us|i)$/, "$1i"],
  [/^(ax|test)is$/, "$1es"],
  [/s?$/, "s"],
];

/**
 * The plurals a Rails app may use for `word`: ActiveSupport's default, then the regular one, which apps configure
 * where the default is odd (`human` → `humen`, `index` → `indices`).
 */
export function plurals(word: string): string[] {
  const [rule, plural] = PLURALS.find(([re]) => re.test(word))!;
  const regular = /[^aeiou]y$/.test(word)
    ? `${word.slice(0, -1)}ies`
    : `${word}${/(?:s|x|z|ch|sh)$/.test(word) ? "es" : "s"}`;
  return [...new Set([word.replace(rule, plural), regular])];
}

const camel = (s: string) => s.replace(/(?:^|_)([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** `admin/users` → `Admin::UsersController`. */
export function controllerName(resource: string): string {
  return `${resource.split("/").map(camel).join("::")}Controller`;
}

export function railsFile(path: string): RailsFile | null {
  const m = /^(.*)\/app\/(controllers|views|helpers|models)\/(.+)$/.exec(path);
  if (!m) return null;
  const [, root, dir, rest] = m as unknown as [string, string, string, string];
  if (dir === "controllers") {
    const c = /^(.+)_controller\.rb$/.exec(rest);
    return c && c[1] !== "application" ? { kind: "controller", root, resource: c[1]! } : null;
  }
  if (dir === "helpers") {
    const h = /^(.+)_helper\.rb$/.exec(rest);
    return h && h[1] !== "application" ? { kind: "helper", root, resource: h[1]! } : null;
  }
  if (dir === "views") {
    const slash = rest.lastIndexOf("/");
    if (slash < 0) return null;
    const resource = rest.slice(0, slash);
    if (resource === "layouts" || resource.startsWith("layouts/")) return null;
    return { kind: "view", root, resource, file: rest.slice(slash + 1) };
  }
  const model = /^(.+)\.rb$/.exec(rest);
  return model && !model[1]!.startsWith("concerns/") ? { kind: "model", root, model: model[1]! } : null;
}

const DEF = /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?]?)/;

/** The method whose `def` is nearest above `offset` (the action at the caret), if any. */
export function actionAt(text: string, offset: number): string | null {
  const lines = text.slice(0, offset).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = DEF.exec(lines[i]!);
    if (m) return m[1]!;
    if (/^\s*class\s/.test(lines[i]!)) return null;
  }
  return null;
}

/** The 0-based line of `def name` in `text`. */
export function defLine(text: string, name: string): number | undefined {
  const i = text.split("\n").findIndex((l) => DEF.exec(l)?.[1] === name);
  return i < 0 ? undefined : i;
}

/** The view's action: its name up to the first dot; partials (`_form`) have none. */
const viewAction = (file: string) => (file.startsWith("_") ? null : file.split(".")[0]!);

async function views(fs: RailsFs, root: string, resource: string, action: string | null): Promise<RailsTarget[]> {
  const dir = `${root}/app/views/${resource}`;
  const names = (await fs.list(dir)) ?? [];
  return names
    .filter((n) => action === null || n.startsWith(`${action}.`))
    .sort()
    .map((n) => ({ path: `${dir}/${n}`, group: "view" }));
}

async function existing(fs: RailsFs, path: string, group: RailsGroup, label?: string): Promise<RailsTarget[]> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const names = await fs.list(dir);
  return names?.includes(path.slice(dir.length + 1)) ? [{ path, group, label }] : [];
}

/** The models `resource` is named after. Rails derives the plural from the model; the way back is ambiguous. */
async function models(fs: RailsFs, root: string, resource: string): Promise<RailsTarget[]> {
  const dir = `${root}/app/models`;
  const names = (await fs.list(dir)) ?? [];
  return names
    .filter((n) => {
      const model = /^(.+)\.rb$/.exec(n)?.[1];
      return model !== undefined && (model === resource || plurals(model).includes(resource));
    })
    .sort()
    .map((n) => ({ path: `${dir}/${n}`, group: "model" }));
}

async function controller(fs: RailsFs, root: string, resource: string, action: string | null): Promise<RailsTarget[]> {
  const path = `${root}/app/controllers/${resource}_controller.rb`;
  const text = await fs.read(path);
  if (text === null) return [];
  const line = action ? defLine(text, action) : undefined;
  const name = controllerName(resource);
  return [{ path, group: "controller", line, label: line === undefined ? name : `${name}#${action}` }];
}

const lastSegment = (resource: string) => resource.slice(resource.lastIndexOf("/") + 1);

export async function railsTargets(path: string, text: string, offset: number, fs: RailsFs): Promise<RailsTarget[]> {
  const file = railsFile(path);
  if (!file) return [];
  const { root } = file;
  switch (file.kind) {
    case "controller": {
      const action = actionAt(text, offset);
      return [
        ...(await views(fs, root, file.resource, action)),
        ...(await existing(fs, `${root}/app/helpers/${file.resource}_helper.rb`, "helper")),
        ...(await models(fs, root, lastSegment(file.resource))),
      ];
    }
    case "view":
      return [
        ...(await controller(fs, root, file.resource, viewAction(file.file))),
        ...(await existing(fs, `${root}/app/helpers/${file.resource}_helper.rb`, "helper")),
      ];
    case "helper":
      return [...(await controller(fs, root, file.resource, null)), ...(await views(fs, root, file.resource, null))];
    case "model": {
      const tables = plurals(lastSegment(file.model));
      const controllers = await Promise.all(tables.map((t) => controller(fs, root, t, null)));
      const migrations = ((await fs.list(`${root}/db/migrate`)) ?? [])
        .filter((n) => new RegExp(`^\\d+_\\w*(?:create|to)_(?:${tables.join("|")})\\.rb$`).test(n))
        .sort()
        .map((n): RailsTarget => ({ path: `${root}/db/migrate/${n}`, group: "migration" }));
      return [...controllers.flat(), ...migrations];
    }
  }
}
