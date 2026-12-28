/**
 * "Run npm install?" (WebStorm): a notification when a package's dependencies changed after the
 * last install, or none are installed, with Install (the detected package manager, in the Run
 * tool window) and Ignore (until the dependencies change again). One per workspace root.
 */
import { registerActions } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, onIdeEvent, type RunConfig } from "@/platform/ipc";
import { validateLanguages } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { scriptPackageManager } from "./npmGutter";
import { notifyInstallFailure } from "./installDependencies";
import { startRun } from "./store";

const LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
/** Rewritten by every install: npm, pnpm, Yarn classic, Yarn's node-modules linker. */
const MARKERS = [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"];
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
/** What an install resolves from, compared between checks: the dependency lists plus overrides, patches and workspaces. */
const INSTALL_FIELDS = [
  ...DEP_FIELDS,
  "bundleDependencies",
  "bundledDependencies",
  "peerDependenciesMeta",
  "dependenciesMeta",
  "overrides",
  "resolutions",
  "workspaces",
  "pnpm.overrides",
  "pnpm.patchedDependencies",
  "pnpm.packageExtensions",
  "pnpm.peerDependencyRules",
];
// ponytail: bun writes bun.lock just after node_modules and leaves no marker, so a lockfile this
// close to the install counts as written by it.
const SLACK_MS = 2000;
// v2: the signature gained `INSTALL_FIELDS` beyond `DEP_FIELDS`; v1 baselines would all read as changed.
const STORE_KEY = "openidea.npmInstall.v2";

export type InstallDue = "missing" | "stale" | null;

/**
 * `installedAt`: newest install output (`null` when there is none); `lockAt`: newest lockfile;
 * `editedAt`: newest `package.json` whose dependencies differ from the last up-to-date check.
 */
export function installDue(f: {
  hasDeps: boolean;
  installedAt: number | null;
  lockAt: number | null;
  editedAt: number | null;
}): InstallDue {
  if (!f.hasDeps) return null;
  if (f.installedAt === null) return "missing";
  return Math.max(f.lockAt ?? 0, f.editedAt ?? 0) > f.installedAt + SLACK_MS ? "stale" : null;
}

/** `value` as JSON with object keys sorted, so reordering entries is no change. */
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
        )
      : value;

/** The install fields of a `package.json`, as compared between checks (scripts, version and the rest do not count). */
export function dependencySignature(pkg: Record<string, unknown> | null): string {
  const at = (path: string) =>
    path
      .split(".")
      .reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), pkg);
  return JSON.stringify(INSTALL_FIELDS.map((f) => canonical(at(f) ?? null)));
}

interface Store {
  /** By `package.json`: its dependency signature when it was last up to date. */
  baseline: Record<string, string>;
  /** By install root: the state Ignore was chosen for. */
  ignored: Record<string, string>;
}

function readStore(): Store {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(STORE_KEY) ?? "{}") as Partial<Store>;
    return { baseline: raw.baseline ?? {}, ignored: raw.ignored ?? {} };
  } catch {
    return { baseline: {}, ignored: {} };
  }
}

function writeStore(update: (s: Store) => void) {
  const store = readStore();
  update(store);
  try {
    globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    // Storage full or unavailable: the prompt only comes back sooner.
  }
}

const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
const parse = (text: string | null) => {
  try {
    const value: unknown = text === null ? null : JSON.parse(text);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const readJson = (path: string) =>
  call(commands.fsReadText(path))
    .then(parse)
    .catch(() => null);
const listDir = async (dir: string) =>
  new Map((await call(commands.fsReadDir(dir)).catch(() => [])).map((e) => [e.name, e]));
const newest = (times: Array<number | null | undefined>) =>
  times.reduce<number | null>((max, t) => (typeof t === "number" && (max === null || t > max) ? t : max), null);

/** The items of the flow list (`[a, 'b']`) whose `[` ends right before `from`, `[]` while it is unclosed. */
function flowListItems(yaml: string, from: number): string[] {
  const items: string[] = [];
  for (const m of yaml.slice(from).matchAll(/#.*|"([^"]*)"|'([^']*)'|\]|[^\s,[\]]+(?: +[^\s,[\]#][^\s,[\]]*)*/g)) {
    if (m[0] === "]") return items;
    const item = m[1] ?? m[2] ?? (m[0].startsWith("#") ? "" : m[0]);
    if (item) items.push(item);
  }
  return [];
}

/** The `packages` items of `pnpm-workspace.yaml` (pnpm also keeps its settings there). */
export function pnpmWorkspacePackages(yaml: string): string[] {
  const flow = /^packages:(?:\s|#[^\n]*\n)*\[/m.exec(yaml);
  if (flow) return flowListItems(yaml, flow.index + flow[0].length);
  const items: string[] = [];
  let inPackages = false;
  for (const line of yaml.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^[\s-]/.test(line)) {
      inPackages = trimmed.startsWith("packages:");
      continue;
    }
    const item = inPackages && trimmed.startsWith("-") ? trimmed.slice(1).split(" #")[0]!.trim() : "";
    if (item) items.push(item.replace(/^['"]|['"]$/g, ""));
  }
  return items;
}

/** `glob` with its `{a,b}` groups written out, nested ones included. */
function expandBraces(glob: string): string[] {
  let globs = [glob];
  for (;;) {
    const next = globs.flatMap((g) => {
      const group = /\{([^{},]*(?:,[^{},]*)+)\}/.exec(g);
      if (!group) return [g];
      const [before, after] = [g.slice(0, group.index), g.slice(group.index + group[0].length)];
      return group[1]!.split(",").map((part) => before + part + after);
    });
    // Each group multiplies the globs: a file with dozens of them must not hang the check.
    if (next.length === globs.length || next.length > 1_000) return globs;
    globs = next;
  }
}

/** The member patterns `dir` declares (`workspaces` in `package.json` or `pnpm-workspace.yaml` `packages`), `[]` when it is no workspace root. */
async function workspacePatterns(dir: string): Promise<string[]> {
  const [pkg, yaml] = await Promise.all([
    readJson(`${dir}/package.json`),
    call(commands.fsReadText(`${dir}/pnpm-workspace.yaml`)).catch(() => null),
  ]);
  const ws = pkg?.workspaces as { packages?: unknown } | unknown[] | undefined;
  const listed = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : [];
  return (
    [...listed, ...pnpmWorkspacePackages(yaml ?? "")]
      .filter((p): p is string => typeof p === "string")
      // Only a `!` before the whole pattern excludes: `{!a,b}` takes `b` alone.
      .flatMap((p) => expandBraces(p).filter((g) => g.startsWith("!") === p.startsWith("!")))
      .map((p) => p.replace(/^(!?)\.\//, "$1").replace(/\/+$/, ""))
  );
}

const globRegex = (glob: string) =>
  new RegExp(
    `^${glob
      .split(/(\*\*\/?|[*?])/)
      .map((part) =>
        part === "**/"
          ? "(.*/)?"
          : part === "**"
            ? ".*"
            : part === "*"
              ? "[^/]*"
              : part === "?"
                ? "[^/]"
                : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("")}$`,
  );

/** Whether the folder at `rel` (relative to the workspace root) is a member by `patterns` (`!` excludes). */
export function isWorkspaceMember(rel: string, patterns: readonly string[]): boolean {
  if (rel === "") return true;
  let member = false;
  for (const p of patterns)
    if (p.startsWith("!")) {
      if (globRegex(p.slice(1)).test(rel)) member = false;
    } else if (globRegex(p).test(rel)) member = true;
  return member;
}

/** `dir` and its ancestors inside the project, nearest first. */
function upTo(dir: string, projectRoot: string): string[] {
  const dirs: string[] = [];
  for (let d = dir; d.length > projectRoot.length && d.startsWith(`${projectRoot}/`); d = dirOf(d)) dirs.push(d);
  return [...dirs, projectRoot];
}

/** `workspacePatterns` by folder, shared by the lookups of one batch: its packages have most ancestors in common. */
type KnownPatterns = Map<string, Promise<string[]>>;

/** Where the package in `dir` installs: the outermost enclosing workspace root in the project, else `dir`. */
async function installRoot(dir: string, projectRoot: string, known: KnownPatterns = new Map()): Promise<string> {
  const dirs = upTo(dir, projectRoot);
  const patterns = await Promise.all(
    dirs.map((d) => {
      const read = known.get(d) ?? workspacePatterns(d);
      known.set(d, read);
      return read;
    }),
  );
  return (
    dirs.findLast((d, i) => patterns[i]!.length > 0 && isWorkspaceMember(dir.slice(d.length + 1), patterns[i]!)) ?? dir
  );
}

/** By install root: the members whose `package.json` changed this session. */
const members = new Map<string, Set<string>>();
/** By install root: when Install last succeeded from here (bun may leave nothing newer behind). */
const resolvedAt = new Map<string, number>();
const installing = new Set<string>();
/** Root and state already notified this session. */
const notified = new Set<string>();

const configuredPackageManager = () => validateLanguages(useProject.getState().settings?.languages).node.packageManager;

async function inspect(root: string) {
  const files = await listDir(root);
  const nodeModules = files.get("node_modules");
  const [modules, yarn, rootPkg] = await Promise.all([
    nodeModules ? listDir(`${root}/node_modules`) : new Map(),
    files.has(".yarn") ? listDir(`${root}/.yarn`) : new Map(),
    readJson(`${root}/package.json`),
  ]);
  const pnp = files.get(".pnp.cjs") ?? files.get(".pnp.js");
  const marked = newest([
    pnp?.mtimeMs,
    yarn.get("install-state.gz")?.mtimeMs,
    ...MARKERS.map((m) => modules.get(m)?.mtimeMs),
  ]);
  // Without a marker (bun), the newest package folder: not `node_modules` itself, which tools such as
  // Vite (`.vite`) or Prisma (`.prisma`) touch without installing anything.
  const packages = newest([...modules.values()].filter((e) => !e.name.startsWith(".")).map((e) => e.mtimeMs));
  const installedAt =
    nodeModules || pnp ? newest([marked ?? packages ?? nodeModules?.mtimeMs, resolvedAt.get(root)]) : null;
  const lockAt = newest(LOCKS.map((l) => files.get(l)?.mtimeMs));
  const memberPaths = [...(members.get(root) ?? [])].filter((p) => p !== `${root}/package.json`);
  const pkgs = [
    { path: `${root}/package.json`, json: rootPkg, mtime: files.get("package.json")?.mtimeMs ?? null },
    ...(await Promise.all(
      memberPaths.map(async (path) => {
        const [json, dir] = await Promise.all([readJson(path), listDir(dirOf(path))]);
        return { path, json, mtime: dir.get("package.json")?.mtimeMs ?? null };
      }),
    )),
  ].map((p) => ({ ...p, signature: dependencySignature(p.json) }));
  const { baseline } = readStore();
  const editedAt = newest(
    pkgs.filter((p) => baseline[p.path] !== undefined && baseline[p.path] !== p.signature).map((p) => p.mtime),
  );
  const hasDeps = pkgs.some((p) =>
    DEP_FIELDS.some((f) => Object.keys((p.json?.[f] as object | undefined) ?? {}).length > 0),
  );
  const due = installDue({ hasDeps, installedAt, lockAt, editedAt });
  if (!due)
    writeStore((s) => {
      for (const p of pkgs) s.baseline[p.path] = p.signature;
    });
  return {
    due,
    pm: scriptPackageManager(rootPkg, [...files.keys()], configuredPackageManager()),
    state: JSON.stringify([due, lockAt, pkgs.map((p) => [p.path, p.signature])]),
  };
}

export function npmInstallConfig(dir: string, pm: string): RunConfig {
  return {
    id: `npm:install:${dir}`,
    name: `${pm} install`,
    kind: "npm",
    command: pm,
    args: ["install"],
    cwd: dir,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
  };
}

const notificationKey = (root: string) => `npm-install:${root}`;

async function install(root: string, pm: string) {
  if (installing.has(root)) return;
  installing.add(root);
  notifications().expire?.(notificationKey(root));
  const done = (code: number | null) => {
    installing.delete(root);
    if (code === 0) resolvedAt.set(root, Date.now());
    check(root);
  };
  try {
    // Puts the configured Node.js first on PATH.
    const [config] = await call(commands.runApplySettings([npmInstallConfig(root, pm)]));
    const session = await startRun(config ?? npmInstallConfig(root, pm), undefined, undefined, { onExit: done });
    if (!session) done(null);
  } catch (e) {
    done(null);
    throw e;
  }
}

/** Checks begun, and by install root the newest one answered: a slower, older check does not undo it. */
let begun = 0;
const answered = new Map<string, number>();

function check(root: string) {
  const project = useProject.getState().project;
  if (!isTauri() || !project?.trusted || installing.has(root)) return;
  const order = ++begun;
  void inspect(root)
    .then(({ due, pm, state }) => {
      if (useProject.getState().project?.root !== project.root) return;
      const outdated = (answered.get(root) ?? 0) > order;
      if (!outdated) answered.set(root, order);
      const key = notificationKey(root);
      if (!due) {
        notifications().expire?.(key);
        return;
      }
      const seen = `${root}\n${pm}\n${state}`;
      if (outdated || installing.has(root) || notified.has(seen) || readStore().ignored[root] === state) return;
      notified.add(seen);
      const command = `${pm} install`;
      const rel = root.slice(project.root.length + 1);
      notifications().notify({
        group: "run",
        level: "warning",
        key,
        // Branch switches rewrite lockfiles: this waits for the user's return, not the desktop.
        system: false,
        title: due === "missing" ? "Dependencies are not installed" : "Dependencies changed since the last install",
        body: rel ? tx`Run '${command}' in '${rel}' to install them.` : tx`Run '${command}' to install them.`,
        actions: [
          { label: "Install", run: () => void install(root, pm) },
          {
            label: "Ignore",
            run: () => {
              writeStore((s) => void (s.ignored[root] = state));
              notifications().expire?.(key);
            },
          },
        ],
      });
    })
    .catch(() => {});
}

/** A `package.json` or lockfile changed in `dir`: checks its install root. */
async function changed(
  dir: string,
  manifest: boolean,
  projectRoot: string,
  known: KnownPatterns,
  checked: Set<string>,
) {
  if (!manifest && (await call(commands.fsEntryKind(`${dir}/package.json`)).catch(() => null)) !== "file") return;
  const root = await installRoot(dir, projectRoot, known);
  if (useProject.getState().project?.root !== projectRoot) return;
  const path = `${dir}/package.json`;
  const paths = members.get(root) ?? new Set<string>();
  members.set(root, paths);
  // One check of a root for the members it had; a member first seen here is read by its own.
  if (paths.has(path) && checked.has(root)) return;
  paths.add(path);
  checked.add(root);
  check(root);
}

/** The `package.json` files and lockfiles at `paths` changed together. */
function changedFiles(paths: string[]) {
  const projectRoot = useProject.getState().project?.root;
  if (!projectRoot) return;
  /** By package folder: whether its `package.json` is among `paths`, not only a lockfile. */
  const dirs = new Map<string, boolean>();
  for (const path of paths) {
    if (!path.startsWith(`${projectRoot}/`) || path.includes("/node_modules/")) continue;
    const dir = dirOf(path);
    dirs.set(dir, dirs.get(dir) || path.endsWith("/package.json"));
  }
  const known: KnownPatterns = new Map();
  const checked = new Set<string>();
  for (const [dir, manifest] of dirs) void changed(dir, manifest, projectRoot, known, checked);
}

/** Install for the active file's package (its workspace root), else the project's. */
async function installForActive(arg: unknown) {
  const projectRoot = useProject.getState().project?.root;
  if (!projectRoot) return;
  const path = typeof arg === "string" ? arg : (maybeEditorService()?.activePath() ?? "");
  const dirs = upTo(path.startsWith(`${projectRoot}/`) ? dirOf(path) : projectRoot, projectRoot);
  const kinds = await Promise.all(dirs.map((d) => call(commands.fsEntryKind(`${d}/package.json`)).catch(() => null)));
  const dir = dirs.find((_, i) => kinds[i] === "file") ?? projectRoot;
  const root = await installRoot(dir, projectRoot);
  await install(root, (await inspect(root)).pm);
}

const recheck = () => members.forEach((_, root) => check(root));

const WATCHED = /\/(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;
const INSTALL_OUTPUT = /\/(node_modules|\.yarn)(\/|$)|\/\.pnp\.c?js$/;

/** The `package.json` of each workspace member, so its dependencies are known before an edit. */
async function workspaceMembers(root: string): Promise<string[]> {
  const patterns = await workspacePatterns(root);
  // ponytail: `dir/*` and literal folders, the usual layouts; deeper globs are picked up on their first change.
  const dirs = (
    await Promise.all(
      patterns.map(async (p) => {
        if (p.startsWith("!")) return [];
        const base = `${root}/${p.replace(/\/\*$/, "")}`;
        if (!p.endsWith("/*")) return p.includes("*") ? [] : [base];
        const entries = await listDir(base);
        return [...entries.values()].filter((e) => e.kind === "dir").map((e) => `${base}/${e.name}`);
      }),
    )
  )
    .flat()
    .filter((d) => isWorkspaceMember(d.slice(root.length + 1), patterns));
  const kinds = await Promise.all(dirs.map((d) => call(commands.fsEntryKind(`${d}/package.json`)).catch(() => null)));
  return dirs.filter((_, i) => kinds[i] === "file").map((d) => `${d}/package.json`);
}

/** The project's package folders: its root and the folders right under it (`web/`, `frontend/`…). */
async function packageDirs(projectRoot: string): Promise<string[]> {
  // ponytail: one level deep; deeper packages are checked on their first change.
  const children = [...(await listDir(projectRoot)).values()].filter(
    (e) => e.kind === "dir" && !e.ignored && !e.excluded && !e.name.startsWith(".") && e.name !== "node_modules",
  );
  const dirs = [projectRoot, ...children.map((e) => `${projectRoot}/${e.name}`)];
  const kinds = await Promise.all(dirs.map((d) => call(commands.fsEntryKind(`${d}/package.json`)).catch(() => null)));
  return dirs.filter((_, i) => kinds[i] === "file");
}

async function open() {
  members.clear();
  resolvedAt.clear();
  notified.clear();
  const projectRoot = useProject.getState().project?.root;
  if (!projectRoot) return;
  const dirs = await packageDirs(projectRoot);
  const known: KnownPatterns = new Map();
  const roots = new Set(await Promise.all(dirs.map((d) => installRoot(d, projectRoot, known))));
  const found = await Promise.all([...roots].map(async (root) => [root, await workspaceMembers(root)] as const));
  if (useProject.getState().project?.root !== projectRoot) return;
  for (const [root, paths] of found) {
    if (!members.has(root)) members.set(root, new Set());
    for (const path of [`${root}/package.json`, ...paths]) members.get(root)!.add(path);
    check(root);
  }
}

export function registerNpmInstall(): () => void {
  void open();
  const disposers = [
    registerActions([
      {
        id: "npm.install",
        title: "Install Node.js Dependencies",
        icon: "project-node",
        category: "Run",
        when: "projectOpen",
        run: ({ arg }) => installForActive(arg).catch(notifyInstallFailure),
      },
    ]),
    onIdeEvent("fsChanged", (e) => {
      const paths = [...e.created, ...e.modified, ...e.removed];
      changedFiles(paths.filter((p) => WATCHED.test(p)));
      if (paths.some((p) => INSTALL_OUTPUT.test(p))) recheck();
    }),
    onIdeEvent("excludedDirsChanged", (e) => {
      if (e.dirs.some((d) => INSTALL_OUTPUT.test(d))) recheck();
    }),
    onIdeEvent("projectTrustChanged", () => recheck()),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) {
        void open();
      } else if (
        validateLanguages(s.settings?.languages).node.packageManager !==
        validateLanguages(prev.settings?.languages).node.packageManager
      ) {
        recheck();
      }
    }),
  ];
  return () => disposers.forEach((d) => d());
}
