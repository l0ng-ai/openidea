/**
 * Go routes: `net/http`'s ServeMux, Gin, Chi and Gorilla mux. A router travels through variables,
 * struct fields, parameters and results, often into another package, and takes a prefix on the
 * way; each registration is read together with every prefix its router can have. One whose path
 * or prefix is only known at runtime is left out rather than shown under a wrong URL.
 */
import type { Call, Expr, Func, GoFile, Struct, TypeRef } from "./source";

export type GoFramework = "net/http" | "Gin" | "Chi" | "Gorilla";

export interface GoRoute {
  framework: GoFramework;
  /** `GET`, `POST`, …, `*` for any. */
  method: string;
  /** The full path, path parameters as `{name}`. */
  url: string;
  matchUrl?: string;
  /** The handler's package, with its type for a method: `users.Handler`. */
  controller: string;
  /** Empty for an inline function. */
  handler: string;
  path: string;
  rel: string;
  /** 0-based line and UTF-16 column of the registration. */
  line: number;
  col: number;
  declarationLength: number;
}

/** What the backend picks Go route sources by (`GO` in `routes.rs`). */
const WORDS = [
  '"github.com/gin-gonic/gin"',
  '"github.com/go-chi/chi',
  '"github.com/gorilla/mux"',
  "ServeMux",
  "HandleFunc(",
  ".Handle(",
  "StripPrefix(",
  ".GET(",
  ".POST(",
  ".PUT(",
  ".PATCH(",
  ".DELETE(",
  '.Get("/',
  '.Post("/',
  '.Put("/',
  '.Patch("/',
  '.Delete("/',
  ".Group(",
  ".PathPrefix(",
  ".Subrouter(",
  ".Route(",
  ".Mount(",
  // A constant with a path, and the module of a `go.mod`.
  '= "/',
  "\ngo 1.",
];

export const mentionsGoRoutes = (text: string) => WORDS.some((word) => text.includes(word));

export function routesOf(files: GoFile[]): GoRoute[] {
  return new Linker(files).routes();
}

/** Where one router serves: what it was created as, plus the prefix of the groups around it. */
interface Router {
  framework: GoFramework;
  /** The router it is a group of, which another one may mount; null for one nothing can mount. */
  base: object | null;
  /** Null when only known at runtime. */
  prefix: string | null;
  /** The function that creates it: each call makes another router. */
  owner?: Func | null;
  /** The methods a Gorilla subrouter is limited to. */
  methods?: (string | null)[];
  /** A Gorilla route being built: what `PathPrefix("/x")` returns. */
  route?: boolean;
}

/** A place that serves a router. */
interface Mount {
  /** What serves it: a router's base, or a function that calls its `ServeHTTP`. */
  base: object | null;
  /** What `StripPrefix` cuts off the URL on the way; null when only known at runtime. */
  stripped: string | null;
  /** Chi's `Mount`, which hands its own routers the rest of the path and anything else all of it. */
  chi?: { parent: Router; pattern: string | null };
  /** The same router by the call that made it. */
  same?: boolean;
}

/** A call being looked into: what the parameters of `func` stand for in it. */
interface Frame {
  func: Func;
  args: Expr[];
  call: Call;
  outer: Frame | null;
  evaluated: Map<object, Router[]>;
  served: Map<string | null, Map<object, Served[]>>;
}

/** `dir` is null for a type of a package outside the project, `name` when only the package is known. */
interface Type {
  dir: string | null;
  name: string | null;
}

/** What a field or a package variable is given anywhere in the project. */
interface Values {
  type: TypeRef | null;
  values: Expr[];
}

interface Package {
  name: string;
  funcs: Map<string, Func[]>;
  types: Map<string, Struct | "interface">;
  vars: Map<string, Values>;
  consts: Map<string, Expr>;
}

/** A call that hands its arguments to a function, or a router to the callback of a Chi group. */
type Caller = { call: Call } | { group: Call };

const VERBS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const CHI_VERBS = new Map(
  [...VERBS, "CONNECT", "TRACE", "QUERY"].map((verb) => [verb[0] + verb.slice(1).toLowerCase(), verb]),
);
/** Router methods that return the router they are called on. */
const SAME_ROUTER: Record<GoFramework, Set<string>> = {
  "net/http": new Set(),
  Gin: new Set([...VERBS, "Any", "Handle", "Match", "Use", "Static", "StaticFS", "StaticFile", "StaticFileFS", "With"]),
  Chi: new Set(["With", "Group"]),
  Gorilla: new Set(["StrictSlash", "SkipClean", "UseEncodedPath"]),
};
/** How many functions of the project may lie between a registration and the call that gives its path. */
const MAX_WRAPPERS = 4;
/** More routes than this for one registration are not worked out. */
const MAX_ROUTES = 2000;
/** More routers than this for one expression is a program this reading doesn't fit. */
const MAX_ROUTERS = 64;
const MAX_DEPTH = 40;

class Linker {
  private readonly packages = new Map<string, Package>();
  private readonly methods = new Map<string, Func[]>();
  private readonly modules: { dir: string; path: string }[] = [];
  private readonly packageDirs = new Map<string, string | null>();
  private readonly callers = new Map<Func, Caller[]>();
  /** Functions a call may reach, its receiver's type being unknown. */
  private readonly maybeCalled = new Set<Func>();
  private readonly fields = new Map<string, Values>();
  private readonly mounts = new Map<object, Mount[]>();
  private readonly types = new Map<object, Type | null>();
  private readonly evaluated = new Map<object, Router[]>();
  private readonly called: Map<object, Callees>[] = [];
  private readonly behind: Frame["served"] = new Map();
  private readonly behindInterface = new Map<object, Type[]>();
  private readonly outside = new Map<object, boolean>();
  private readonly made = new Map<Call, Map<object, object>>();
  /** Functions that hand requests on to a router they know: `func (s *Server) ServeHTTP(…)`. */
  private readonly dispatchers = new Set<Func>();
  /** Those that hand on to the router they are registered on: a batch endpoint. */
  private readonly loops = new Set<object>();
  /** Whether a ServeMux may be behind a prefix. */
  private readonly strips: boolean;
  private readonly servedUnder = {
    chi: new Map<object, (string | null)[]>(),
    other: new Map<object, (string | null)[]>(),
  };
  private depth = 0;
  /** The item each list being ranged over is at, while the routes of a registration are read. */
  private readonly item = new Map<Expr, Item>();
  /** A list met on the way whose items have to be gone through one by one. */
  private ranged: { element: Expr; items: Item[] } | null = null;
  /** The outermost call that gave a part of the text read. */
  private givenBy: Frame | null = null;

  constructor(private readonly files: GoFile[]) {
    for (const file of files) this.declare(file);
    // Before anything asks for the type of a package variable.
    for (const file of files)
      for (const { target, value } of file.assignments)
        if (target.kind === "name" || target.kind === "imported") this.variable(target)?.values.push(value);
    for (const file of files) {
      for (const { target, value } of file.assignments) if (target.kind === "member") this.linkField(target, value);
      for (const literal of file.literals) this.linkLiteral(literal);
    }
    const calls = files.flatMap((file) => file.calls);
    this.strips = calls.some(({ fn }) => fn.kind === "imported" && fn.pkg === "net/http" && fn.name === "StripPrefix");
    for (const call of calls) this.linkCall(call);
    for (const file of files)
      for (const value of file.values)
        if (value.kind === "name" || value.kind === "imported" || value.kind === "member")
          for (const func of this.callees(value, 1).funcs) this.maybeCalled.add(func);
    // Before the calls on them: `s.router = s.router.PathPrefix("/api").Subrouter()`.
    for (const field of this.fields.values()) this.givenRouters(field, true);
    for (const { vars } of this.packages.values())
      for (const variable of vars.values()) this.givenRouters(variable, false);
    for (const call of calls) this.routers(call);

    const dispatches = calls.flatMap(({ fn, within: func }) =>
      func && fn.kind === "member" && fn.name === "ServeHTTP" && !this.fromParameter(fn.of)
        ? [{ of: fn.of, func }]
        : [],
    );
    // One may hand on to another.
    for (let size = -1; size !== this.dispatchers.size;) {
      size = this.dispatchers.size;
      this.behind.clear();
      for (const { of, func } of dispatches) if (this.served(of).length) this.dispatchers.add(func);
    }
    for (const call of calls) this.linkMount(call);
    for (const { of, func } of dispatches)
      for (const { router, stripped } of this.served(of)) {
        if (!router.base) continue;
        if (this.isBehind(func, router.base)) this.loops.add(func);
        else append(this.mounts, router.base, { base: func, stripped });
      }
  }

  private isBehind(base: object, outer: object, seen = new Set<object>()): boolean {
    if (base === outer) return true;
    if (seen.has(base)) return false;
    seen.add(base);
    return (this.mounts.get(base) ?? []).some((mount) => mount.base && this.isBehind(mount.base, outer, seen));
  }

  routes(): GoRoute[] {
    const routes = new Map<GoFile, GoRoute[]>(this.files.map((file) => [file, []]));
    const fileOf = new Map(this.files.flatMap((file) => file.calls.map((call) => [call, file] as const)));
    const lines = new Map<GoFile, number[]>();
    const seen = new Set<string>();
    const add = (at: Call, handler: Expr | undefined, found: Registered[]) => {
      const file = fileOf.get(at)!;
      const { path, rel, text } = file.source;
      for (const { framework, method, url, matchUrl } of found) {
        const key = `${path} ${at.offset} ${framework} ${method} ${matchUrl ?? url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        let starts = lines.get(file);
        if (!starts) lines.set(file, (starts = lineStarts(text)));
        const line = lineAt(starts, at.offset);
        const target = this.handlerName(handler, file);
        const declarationLength = "name" in at.fn ? at.fn.name.length : 0;
        routes.get(file)!.push({
          framework,
          method,
          url,
          matchUrl,
          ...target,
          path,
          rel,
          line,
          col: at.offset - starts[line]!,
          declarationLength,
        });
      }
    };
    for (const call of fileOf.keys()) {
      const { found, unknown } = this.registered(call);
      const handler = this.handlerOf(call);
      add(call, handler, found);
      // `func (a *App) Get(path string, h http.HandlerFunc) { a.router.HandleFunc(path, h) }`: a route for each call.
      if (unknown) this.wrapped(call, [], (at, frame, inner) => add(at, given(handler, frame), inner));
    }
    for (const found of routes.values()) found.sort((a, b) => a.line - b.line || a.col - b.col);
    return [...routes.values()].flat();
  }

  /**
   * The routes of a registration that depends on what its function is called with: for each call of
   * the function, and of the function that one is in while something is still missing.
   */
  private wrapped(
    call: Call,
    inside: { func: Func; call: Call }[],
    add: (at: Call, frame: Frame, found: Registered[]) => void,
    budget = { calls: MAX_ROUTES },
  ) {
    const func = (inside.at(-1)?.call ?? call).within;
    if (!func || inside.some((each) => each.func === func)) return;
    for (const caller of this.callers.get(func) ?? []) {
      if (!("call" in caller)) continue;
      // Each function in between multiplies the ways through it.
      if (inside.length && budget.calls-- <= 0) return;
      const through = [...inside, { func, call: caller.call }];
      const frame = through.reduceRight<Frame | null>((outer, each) => enter(each.func, each.call, outer), null)!;
      const { found, unknown } = this.registered(call, frame);
      for (const each of found) add(each.at ?? call, frame, [each]);
      if (unknown && through.length < MAX_WRAPPERS) this.wrapped(call, through, add, budget);
    }
  }

  // --- Declarations and calls -------------------------------------------------------------

  private declare(file: GoFile) {
    if (file.module) this.modules.push({ dir: file.dir, path: file.module });
    let pkg = this.packages.get(file.dir);
    if (!pkg) {
      pkg = { name: file.packageName, funcs: new Map(), types: new Map(), vars: new Map(), consts: new Map() };
      this.packages.set(file.dir, pkg);
    }
    for (const func of file.funcs) {
      append(pkg.funcs, func.receiver ? `${func.receiver}.${func.name}` : func.name, func);
      if (func.receiver) append(this.methods, func.name, func);
    }
    for (const [name, type] of file.types) pkg.types.set(name, type);
    for (const [name, value] of file.consts) pkg.consts.set(name, value);
    for (const [name, { type, values }] of file.vars) pkg.vars.set(name, { type, values: [...values] });
  }

  private linkCall(call: Call) {
    const { funcs, certain } = this.callees(call.fn, call.args.length);
    for (const func of funcs) {
      if (certain) append(this.callers, func, { call });
      else this.maybeCalled.add(func);
    }
    if (call.fn.kind !== "member") return;
    // `r.Route("/users", func(r chi.Router) { … })`, or a function's name in its place.
    const callback = call.fn.name === "Route" ? call.args[1] : call.fn.name === "Group" ? call.args[0] : undefined;
    if (!callback) return;
    const { funcs: callbacks, certain: known } = this.callees(callback, 1);
    for (const func of callbacks) {
      if (known) append(this.callers, func, { group: call });
      else this.maybeCalled.add(func);
    }
  }

  private linkField(target: Extract<Expr, { kind: "member" }>, value: Expr) {
    const field = this.field(this.typeOf(target.of), target.name);
    if (field) this.valuesOf(field).values.push(value);
  }

  private linkLiteral({ type, fields }: Extract<Expr, { kind: "struct" }>) {
    const resolved = this.resolve(type);
    const struct = this.struct(resolved);
    for (const { key, value } of fields) {
      const name = typeof key === "number" ? struct?.fields[key]?.name : key;
      const field = name === undefined ? null : this.field(resolved, name);
      if (field) this.valuesOf(field).values.push(value);
    }
  }

  private valuesOf({ key, type }: { key: string; type: TypeRef | null }): Values {
    let field = this.fields.get(key);
    if (!field) this.fields.set(key, (field = { type, values: [] }));
    return field;
  }

  /** The functions `fn` names. Not `certain` when the receiver's type is unknown and several types have the method. */
  private callees(fn: Expr, args: number): Callees {
    const called = (this.called[args] ??= new Map());
    return remember(called, identity(fn), { funcs: [], certain: true }, () => this.findCallees(fn, args));
  }

  private findCallees(fn: Expr, args: number): Callees {
    const none = { funcs: [], certain: true };
    switch (fn.kind) {
      case "func":
        return { funcs: [fn.func], certain: true };
      case "local":
        return {
          funcs: fn.variable.values.flatMap((value) => this.callees(value, args).funcs),
          certain: true,
        };
      case "name":
        return { funcs: this.packages.get(fn.dir)?.funcs.get(fn.name) ?? [], certain: true };
      // `for _, register := range []func(chi.Router){users.Routes, posts.Routes}`
      case "element":
        return { funcs: this.items(fn.of).flatMap((item) => this.callees(item, args).funcs), certain: true };
      // `r.Route("/users", users.Routes(db))`: the function returned.
      case "call": {
        const { funcs, certain } = this.callees(fn.fn, fn.args.length);
        const returned = funcs.flatMap((func) => func.returns.flatMap(([value]) => (value ? [value] : [])));
        return { funcs: returned.flatMap((value) => this.callees(value, args).funcs), certain };
      }
      case "imported": {
        const dir = this.packageDir(fn.pkg, fn.dir);
        return dir === null ? none : { funcs: this.packages.get(dir)?.funcs.get(fn.name) ?? [], certain: true };
      }
      case "member": {
        const type = this.typeOf(fn.of);
        if (type && type.dir === null) return none;
        const own = type && this.method(type, fn.name);
        if (own?.length) return { funcs: own, certain: true };
        const made = this.concrete(fn.of).flatMap((each) => this.method(each, fn.name));
        if (made.length) return { funcs: [...new Set(made)], certain: true };
        const candidates = (this.methods.get(fn.name) ?? []).filter(
          (func) => takes(func, args) && (type?.name !== null || func.dir === type.dir),
        );
        return { funcs: candidates, certain: candidates.length === 1 };
      }
      default:
        return none;
    }
  }

  /** The project's types behind an interface: what a constructor returns, or a list being ranged over holds. */
  private concrete(expr: Expr): Type[] {
    return remember(this.behindInterface, identity(expr), [], () => {
      const each = (values: Expr[]) => values.flatMap((value) => this.concrete(value));
      const type = this.typeOf(expr);
      if (type?.dir && type.name && this.packages.get(type.dir)?.types.get(type.name) !== "interface") return [type];
      switch (expr.kind) {
        case "local":
          return each(expr.variable.values);
        case "element":
          return each(this.items(expr.of));
        case "member": {
          const field = this.field(this.typeOf(expr.of), expr.name);
          return field ? each(this.valuesOf(field).values) : [];
        }
        case "result":
        case "call": {
          const call = expr.kind === "call" ? expr : expr.of;
          const index = expr.kind === "call" ? 0 : expr.index;
          if (call.kind !== "call") return [];
          const { funcs, certain } = this.callees(call.fn, call.args.length);
          if (!certain) return [];
          return funcs.flatMap((func) =>
            each(func.returns.flatMap((values) => (values[index] ? [values[index]] : []))),
          );
        }
        default:
          return [];
      }
    });
  }

  private items(list: Expr): Expr[] {
    if (list.kind === "list") return list.items;
    const values = list.kind === "local" ? list.variable.values : [];
    return values.length === 1 && values[0]!.kind === "list" ? values[0]!.items : [];
  }

  private method(type: Type, name: string, depth = 0): Func[] {
    if (type.dir === null || type.name === null || depth > 4) return [];
    const own = this.packages.get(type.dir)?.funcs.get(`${type.name}.${name}`);
    if (own) return own;
    for (const field of this.struct(type)?.fields ?? []) {
      const promoted = field.embedded && field.type ? this.method(this.resolve(field.type), name, depth + 1) : [];
      if (promoted.length) return promoted;
    }
    return [];
  }

  // --- Types ------------------------------------------------------------------------------

  private struct(type: Type | null): Struct | null {
    const found = type?.dir != null && type.name ? this.packages.get(type.dir)?.types.get(type.name) : undefined;
    return found && found !== "interface" ? found : null;
  }

  private resolve(type: TypeRef): Type {
    return { dir: type.pkg === null ? type.dir : this.packageDir(type.pkg, type.dir), name: type.name };
  }

  private field(type: Type | null, name: string, depth = 0): { key: string; type: TypeRef | null } | null {
    const fields = this.struct(type)?.fields;
    if (!fields || depth > 4) return null;
    const own = fields.find((field) => field.name === name);
    if (own) return { key: `${type!.dir}|${type!.name}|${name}`, type: own.type };
    for (const { embedded, type: inner } of fields) {
      const promoted = embedded && inner ? this.field(this.resolve(inner), name, depth + 1) : null;
      if (promoted) return promoted;
    }
    return null;
  }

  private typeOf(expr: Expr): Type | null {
    // Null for a variable assigned from itself: `log = log.With(…)`.
    return remember(this.types, identity(expr), null, () => this.findType(expr));
  }

  private findType(expr: Expr): Type | null {
    const first = (values: Expr[]) => {
      for (const value of values) {
        const type = this.typeOf(value);
        if (type) return type;
      }
      return null;
    };
    switch (expr.kind) {
      case "local":
        return expr.variable.type ? this.resolve(expr.variable.type) : first(expr.variable.values);
      case "name":
      case "imported": {
        const variable = this.variable(expr);
        return variable ? (variable.type ? this.resolve(variable.type) : first(variable.values)) : null;
      }
      case "member": {
        const field = this.field(this.typeOf(expr.of), expr.name);
        return field?.type ? this.resolve(field.type) : null;
      }
      case "struct":
        return this.resolve(expr.type);
      case "result":
        return expr.of.kind === "call" ? this.resultType(expr.of, expr.index) : null;
      case "call":
        return this.resultType(expr, 0);
      default:
        return null;
    }
  }

  private resultType({ fn, args }: Call, index: number): Type | null {
    const { funcs, certain } = this.callees(fn, args.length);
    if (funcs.length) {
      const result = certain ? funcs[0]!.results[index] : null;
      return result ? this.resolve(result) : null;
    }
    // A constructor in a file that names no route: `users.NewHandler(db)`.
    if (index !== 0 || (fn.kind !== "name" && fn.kind !== "imported") || !fn.name.startsWith("New")) return null;
    const dir = fn.kind === "name" ? fn.dir : this.packageDir(fn.pkg, fn.dir);
    if (dir === null) return { dir, name: null };
    const name = fn.name.slice(3);
    return { dir, name: this.packages.get(dir)?.types.has(name) ? name : null };
  }

  private variable(expr: Extract<Expr, { kind: "name" | "imported" }>) {
    const dir = expr.kind === "name" ? expr.dir : this.packageDir(expr.pkg, expr.dir);
    return dir === null ? undefined : this.packages.get(dir)?.vars.get(expr.name);
  }

  /**
   * The folder an import path names: by the modules of the project's `go.mod` files, or without
   * one above the importing file, the folder sharing the most trailing names with the path.
   */
  private packageDir(pkg: string, from: string): string | null {
    const key = `${from}|${pkg}`;
    let dir = this.packageDirs.get(key);
    if (dir === undefined) this.packageDirs.set(key, (dir = this.findPackage(pkg, from)));
    return dir;
  }

  private findPackage(pkg: string, from: string): string | null {
    if (this.modules.some((module) => `${from}/`.startsWith(`${module.dir}/`))) {
      const owners = this.modules.filter((module) => `${pkg}/`.startsWith(`${module.path}/`));
      const near = (module: { dir: string }) => common(module.dir.split("/"), from.split("/"));
      const [owner] = owners.toSorted((a, b) => b.path.length - a.path.length || near(b) - near(a));
      return owner ? owner.dir + pkg.slice(owner.path.length) : null;
    }
    if (pkg === "net/http") return null;
    const names = pkg.split("/").toReversed();
    let best: string | null = null;
    let most = 0;
    for (const dir of this.packages.keys()) {
      const shared = common(names, dir.split("/").toReversed());
      if (shared > most) [best, most] = [dir, shared];
      else if (shared === most) best = null;
    }
    return best;
  }

  // --- Routers ----------------------------------------------------------------------------

  private routers(expr: Expr, frame: Frame | null = null): Router[] {
    if (this.depth > MAX_DEPTH) return [];
    this.depth++;
    try {
      const routers = this.evaluate(expr, frame);
      return routers.length > 1 ? distinct(routers) : routers;
    } finally {
      this.depth--;
    }
  }

  /** `evaluate` once for `key`; a value that depends on itself has no router. */
  private once(key: object, evaluate: () => Router[], frame: Frame | null = null): Router[] {
    return remember(frame?.evaluated ?? this.evaluated, key, [], evaluate);
  }

  private evaluate(expr: Expr, frame: Frame | null): Router[] {
    const each = (values: Expr[]) => values.flatMap((value) => this.routers(value, frame));
    switch (expr.kind) {
      case "local": {
        const { variable } = expr;
        const { param, type, values } = variable;
        const passed = param && argument(param, frame);
        if (passed) return passed.arg ? this.routers(passed.arg, passed.frame) : [];
        if (param) return this.once(variable, () => this.parameter(param.func, param.index, type));
        return this.once(variable, () => (values.length ? each(values) : zeroValue(type, variable)), frame);
      }
      case "name":
      case "imported": {
        if (expr.kind === "imported" && expr.pkg === "net/http" && expr.name === "DefaultServeMux")
          return [DEFAULT_MUX];
        const variable = this.variable(expr);
        if (!variable) return [];
        return this.givenRouters(variable, false);
      }
      case "member": {
        const of = this.routers(expr.of, frame);
        // A Gin engine embeds its root group.
        if (of.length) return expr.name === "RouterGroup" ? of : [];
        return this.fieldRouters(this.typeOf(expr.of), expr.name);
      }
      case "struct":
        return this.once(expr, () => zeroValue({ ...expr.type, pointer: false }, expr));
      case "result":
        return expr.of.kind === "call" ? this.callRouters(expr.of, expr.index, frame) : [];
      case "call":
        return this.once(expr, () => this.callRouters(expr, 0, frame), frame);
      default:
        return [];
    }
  }

  /** The routers method `name` is called on: the expression's, or those its struct embeds unless it has its own. */
  private receiver(expr: Expr, name: string, frame: Frame | null = null): Router[] {
    const own = this.routers(expr, frame);
    return own.length ? own : this.embedded(expr, name);
  }

  private embedded(expr: Expr, name: string): Router[] {
    const type = this.typeOf(expr);
    if (!type || this.method(type, name).length) return [];
    return (this.struct(type)?.fields ?? [])
      .filter((field) => field.embedded && frameworkOf(field.type))
      .flatMap((field) => this.fieldRouters(type, field.name));
  }

  private fieldRouters(owner: Type | null, name: string): Router[] {
    const field = this.field(owner, name);
    if (!field) return [];
    return this.givenRouters(this.valuesOf(field), true);
  }

  private givenRouters(given: Values, field: boolean): Router[] {
    const { type, values } = given;
    return this.once(given, () => {
      const own = new Set<Expr>(values.filter((value) => this.dependsOn(value, given)));
      let routers = values.flatMap((value) => (own.has(value) ? [] : this.routers(value)));
      for (const value of own) {
        this.evaluated.set(given, routers);
        const next = this.routers(value);
        if (next.length) routers = next;
      }
      if (routers.length) return routers;
      return field ? this.unassigned(type, values.length > 0, given) : values.length ? [] : zeroValue(type, given);
    });
  }

  /** Whether `expr` is made from the field or package variable it is given to. */
  private dependsOn(expr: Expr, given: Values, seen = new Set<object>()): boolean {
    if (seen.has(identity(expr))) return false;
    seen.add(identity(expr));
    const any = (exprs: Expr[]) => exprs.some((each) => this.dependsOn(each, given, seen));
    switch (expr.kind) {
      case "local":
        return any(expr.variable.values);
      case "name":
      case "imported":
        return this.variable(expr) === given;
      case "member": {
        const field = this.field(this.typeOf(expr.of), expr.name);
        return (!!field && this.valuesOf(field) === given) || any([expr.of]);
      }
      case "result":
        return any([expr.of]);
      case "call":
        return any([expr.fn, ...expr.args]);
      default:
        return false;
    }
  }

  private parameter(func: Func, index: number, type: TypeRef | null): Router[] {
    const callers = this.callers.get(func) ?? [];
    const routers = callers.flatMap((caller) => {
      if ("call" in caller) return caller.call.args[index] ? this.routers(caller.call.args[index]) : [];
      const { fn, args } = caller.group;
      if (fn.kind !== "member" || index) return [];
      return this.receiver(fn.of, fn.name)
        .filter((router) => router.framework === "Chi")
        .map((router) => (fn.name === "Route" ? within(router, this.text(args[0])) : router));
    });
    return routers.length
      ? routers
      : this.unassigned(type, callers.length > 0 || this.maybeCalled.has(func) || func.literal, func.params[index]!);
  }

  /**
   * The router of a parameter or field no value was found for. A Gin engine starts at the root
   * wherever it comes from. Others may have a prefix before them: they are taken to have none only
   * when nothing in the project gives them a value, and a Gin group never is.
   */
  private unassigned(type: TypeRef | null, given: boolean, base: object): Router[] {
    const framework = frameworkOf(type);
    if (!framework || type!.name === "RouterGroup") return [];
    const root = framework === "net/http" ? !this.strips : type!.name === "Engine";
    return given && !root ? [] : [{ framework, base, prefix: "" }];
  }

  private callRouters(call: Call, index: number, frame: Frame | null): Router[] {
    const { fn, args, within: owner } = call;
    if (fn.kind === "imported") {
      const framework = constructed(fn.pkg, fn.name);
      if (framework) return [{ framework, base: call, prefix: "", owner }];
    }
    const derived = (routers: Router[]) => routers.flatMap((router) => this.derived(router, fn, args, frame));
    if (fn.kind === "member" && !index) {
      const own = this.routers(fn.of, frame);
      if (own.length) return derived(own);
    }
    const { funcs, certain } = this.callees(fn, args.length);
    if (!funcs.length) return fn.kind === "member" && !index ? derived(this.embedded(fn.of, fn.name)) : [];
    if (!certain) return [];
    return funcs.flatMap((func) => {
      const inner = returnsRouter(func, index) ? enter(func, call, frame) : null;
      const values = inner ? func.returns.flatMap((each) => (each[index] ? [each[index]] : [])) : [];
      return values
        .flatMap((value) => this.routers(value, inner))
        .map((router) =>
          router.base && router.owner === func ? { ...router, base: this.madeBy(call, router.base), owner } : router,
        );
    });
  }

  /** The router `call` gets from a function that makes a new one, `base`, each time. */
  private madeBy(call: Call, base: object): object {
    let made = this.made.get(call);
    if (!made) this.made.set(call, (made = new Map()));
    let own = made.get(base);
    if (!own) {
      made.set(base, (own = {}));
      append(this.mounts, base, { base: own, stripped: "", same: true });
    }
    return own;
  }

  /** What `router.name(args)` returns, when that is a router. */
  private derived(router: Router, fn: Expr, args: Expr[], frame: Frame | null): Router[] {
    const name = fn.kind === "member" ? fn.name : "";
    if (SAME_ROUTER[router.framework].has(name) && !router.route) return [router];
    if (router.framework === "Gin") return name === "Group" ? [within(router, this.text(args[0], frame))] : [];
    if (router.framework === "Chi") return name === "Route" ? [within(router, this.text(args[0], frame))] : [];
    if (router.framework !== "Gorilla") return [];
    switch (name) {
      case "PathPrefix":
      case "Path":
        return [{ ...within(router, this.text(args[0], frame)), route: true }];
      case "Methods":
        return [{ ...router, route: true, methods: args.map((arg) => this.text(arg, frame)) }];
      case "Subrouter":
        return router.route ? [{ ...router, route: false }] : [];
      case "NewRoute":
      case "Name":
      case "Host":
      case "Headers":
      case "HeadersRegexp":
      case "Queries":
      case "Schemes":
      case "MatcherFunc":
        return [{ ...router, route: true }];
      default:
        return [];
    }
  }

  // --- Mounts -----------------------------------------------------------------------------

  /** `r.Mount("/admin", adminRouter())`, `mux.Handle("/api/", http.StripPrefix("/api", api))`. */
  private linkMount(call: Call) {
    const handler = this.handlerOf(call);
    if (!handler) return;
    const { fn, args } = call;
    const mounts = fn.kind === "member" && fn.name === "Mount";
    const parents = this.registrars(call);
    if (!parents.length && !mounts) return;
    for (const { router, stripped } of this.served(handler)) {
      if (!router.base) continue;
      // Mounted by a router nothing is known about.
      if (!parents.length && router.framework === "Chi")
        append(this.mounts, router.base, { base: null, stripped: null });
      for (const parent of parents) {
        if (parent.base === router.base) continue;
        const pattern = stripped === null ? null : (this.text(args[0])?.replace(/\/?\*?$/, "") ?? null);
        const chi = mounts && parent.framework === "Chi" ? { parent, pattern } : undefined;
        append(this.mounts, router.base, { base: parent.base, stripped, chi });
      }
    }
  }

  /**
   * The routers behind a handler, through the middleware around them and the functions that hand
   * requests on; `stripped` is null for one that is behind some handler, but maybe not this one.
   */
  private served(handler: Expr, frame: Frame | null = null, stripped: string | null = ""): Served[] {
    const all = frame?.served ?? this.behind;
    let known = all.get(stripped);
    if (!known) all.set(stripped, (known = new Map()));
    return remember(known, identity(handler), [], () => {
      const served = new Map<string, Map<object | null, Served>>();
      for (const each of this.findServed(handler, frame, stripped)) {
        const key = `${each.stripped === null} ${each.stripped}`;
        let same = served.get(key);
        if (!same) served.set(key, (same = new Map()));
        same.set(each.router.base, each);
      }
      return [...served.values()].flatMap((same) => [...same.values()]);
    });
  }

  private findServed(handler: Expr, frame: Frame | null, stripped: string | null): Served[] {
    const inside = (expr: Expr, at = frame, cut = stripped) => this.served(expr, at, cut);
    if (handler.kind === "member" && handler.name === "ServeHTTP") return inside(handler.of);
    const passed = handler.kind === "local" && handler.variable.param && argument(handler.variable.param, frame);
    if (passed) return passed.arg ? inside(passed.arg, passed.frame) : [];

    const routers = this.receiver(handler, "ServeHTTP", frame);
    if (routers.length) return routers.map((router) => ({ router, stripped }));
    const type = this.typeOf(handler);
    const hands = [...(type ? this.method(type, "ServeHTTP") : []), ...this.functionsOf(handler)];
    const dispatcher = hands.find((func) => this.dispatchers.has(func));
    if (dispatcher) return [{ router: { framework: "net/http", base: dispatcher, prefix: "" }, stripped }];

    if (handler.kind === "local") return handler.variable.values.flatMap((value) => inside(value));
    if (handler.kind === "member") {
      const field = this.field(this.typeOf(handler.of), handler.name);
      const values = field ? this.valuesOf(field).values : [];
      return values.flatMap((value) => (this.fromParameter(value) ? [] : inside(value, null)));
    }
    if (handler.kind !== "call") return [];
    const call = handler;
    const { fn, args } = call;
    if (fn.kind === "imported" && fn.pkg === "net/http" && fn.name === "StripPrefix" && args[1]) {
      const prefix = this.text(args[0], frame);
      return inside(args[1], frame, stripped === null || prefix === null ? null : stripped + prefix);
    }
    const { funcs, certain } = this.callees(fn, args.length);
    if (!funcs.length) return args.flatMap((arg) => inside(arg));
    return funcs.flatMap((func) => {
      const inner = returnsRouter(func, 0) ? enter(func, call, frame) : null;
      if (!inner) return [];
      const returned = func.returns.flatMap(([value]) =>
        value ? inside(value, inner, certain ? stripped : null) : [],
      );
      if (returned.length) return returned;
      // A middleware takes a handler; anything else makes one of its own from its arguments.
      return args.flatMap((arg, i) => (isHandlerType(func.params[i]?.type) ? inside(arg) : []));
    });
  }

  private functionsOf(handler: Expr): Func[] {
    if (handler.kind === "call" || handler.kind === "local") return [];
    const { funcs, certain } = this.callees(handler, 2);
    return certain ? funcs : [];
  }

  /** Whether a value comes from outside the function: a middleware's `next` is another router in each call. */
  private fromParameter(expr: Expr): boolean {
    return remember(this.outside, identity(expr), false, () => {
      const any = (values: Expr[]) => values.some((value) => this.fromParameter(value));
      if (expr.kind === "local") return !!expr.variable.param || any(expr.variable.values);
      if (expr.kind === "member") return this.fromParameter(expr.of);
      if (expr.kind === "concat") return any([expr.left, expr.right]);
      return expr.kind === "call" && (any(expr.args) || this.fromParameter(expr.fn));
    });
  }

  /** What the paths of a router begin with, for each place that serves it. */
  private prefixes(router: Router): (string | null)[] {
    return this.prefixesOf(router.base, router.framework === "Chi").map((before) => joined(before, router.prefix));
  }

  /** The same for a base; without `chi`, only what is no longer in the URL the router sees. */
  private prefixesOf(base: object | null, chi: boolean): (string | null)[] {
    const mounts = base ? this.mounts.get(base) : undefined;
    if (!base || !mounts) return [""];
    const cache = chi ? this.servedUnder.chi : this.servedUnder.other;
    const known = cache.get(base);
    if (known) return known;
    cache.set(base, []);
    const prefixes = mounts.flatMap((mount) => {
      if (mount.same) return this.prefixesOf(mount.base, chi);
      if (chi && mount.chi) {
        const { parent, pattern } = mount.chi;
        return this.prefixes(parent).map((before) => joined(before, pattern));
      }
      // Chi finds the rest of the path through a handler of the project's own too.
      const through = chi && mount.stripped === "" && this.dispatchers.has(mount.base as Func);
      return this.prefixesOf(mount.base, through).map((before) => joined(before, mount.stripped));
    });
    const unique = [...new Set(prefixes)].slice(0, MAX_ROUTERS);
    cache.set(base, unique);
    return unique;
  }

  // --- Registrations ----------------------------------------------------------------------

  /** The routers `call` is made on; `http.HandleFunc` registers on the default ServeMux. */
  private registrars({ fn }: Call, frame: Frame | null = null): Router[] {
    if (fn.kind === "member") return this.receiver(fn.of, fn.name, frame);
    return fn.kind === "imported" && fn.pkg === "net/http" && /^Handle(?:Func)?$/.test(fn.name) ? [DEFAULT_MUX] : [];
  }

  /** The argument that serves the requests, for a call that may register one. */
  private handlerOf({ fn, args }: Call): Expr | undefined {
    if (fn.kind !== "member" && fn.kind !== "imported") return undefined;
    // Gorilla's `Handler(h)` ends a route whose path was given before.
    if (args.length < 2 && !/^Handler(?:Func)?$/.test(fn.name)) return undefined;
    return args.at(-1);
  }

  /** The routes `call` declares; `unknown` when some have a path or prefix it doesn't tell. */
  private registered(call: Call, frame: Frame | null = null): { found: Registered[]; unknown: boolean } {
    const none = { found: [], unknown: false };
    const handler = this.handlerOf(call);
    if (!handler || (call.fn.kind !== "member" && call.fn.kind !== "imported")) return none;
    const { name } = call.fn;
    let unknown = false;
    const found = this.registrars(call, frame).flatMap((router) => {
      const { framework } = router;
      return this.registrations(router, name, call, frame).flatMap(({ path, methods, at }) => {
        unknown ||= path === null || router.prefix === null || methods.includes(null);
        return this.prefixes(router).flatMap((prefix) => {
          if (prefix === null || path === null) return [];
          const raw = joinPath(framework, prefix, path);
          const url = normalize(framework, raw);
          const matchUrl = catchAll(framework, raw) ? url.slice(0, url.lastIndexOf("/") + 1) + "**" : undefined;
          return methods.flatMap((method) => (method ? [{ framework, method, url, matchUrl, at }] : []));
        });
      });
    });
    if (!found.length) return { found, unknown };
    // A router in the handler's place has its own routes.
    const others = this.served(handler, frame).some(({ router }) => !router.base || !this.loops.has(router.base));
    return others ? none : { found, unknown };
  }

  /** What `registration` says, for each item of the lists its arguments come from: `for _, path := range paths`. */
  private registrations(
    router: Router,
    name: string,
    call: Call,
    frame: Frame | null,
    ways = 1,
  ): { methods: (string | null)[]; path: string | null; at?: Call }[] {
    this.startReading();
    const route = this.registration(router, name, call, frame);
    const { ranged, givenBy } = this;
    if (!route) return [];
    if (!ranged) return [{ ...route, at: givenBy?.call }];
    const { element, items } = ranged;
    if (ways * items.length > MAX_ROUTES) return [{ methods: [null], path: null }];
    return items.flatMap((item) => {
      this.item.set(element, item);
      const found = this.registrations(router, name, call, frame, ways * items.length);
      this.item.delete(element);
      return found;
    });
  }

  private registration(
    router: Router,
    name: string,
    call: Call,
    frame: Frame | null,
  ): { methods: (string | null)[]; path: string | null } | null {
    const [first, second] = call.args;
    const path = this.text(first, frame);
    switch (router.framework) {
      case "Gin":
        if (VERBS.includes(name)) return { methods: [name], path };
        if (name === "Any") return { methods: ["*"], path };
        if (name === "Handle") return { methods: [path], path: this.text(second, frame) };
        if (name === "Match")
          return {
            methods: first?.kind === "list" ? first.items.map((item) => this.text(item, frame)) : [],
            path: this.text(second, frame),
          };
        return null;
      case "Chi":
        if (CHI_VERBS.has(name)) return { methods: [CHI_VERBS.get(name)!], path };
        if (name === "Method" || name === "MethodFunc")
          return { methods: [path?.toUpperCase() ?? null], path: this.text(second, frame) };
        return name === "Handle" || name === "HandleFunc" ? pattern(path) : null;
      case "Gorilla": {
        const direct = !router.route && (name === "Handle" || name === "HandleFunc");
        const built = router.route && /^Handler(?:Func)?$/.test(name) && this.hasPath(call);
        if (!direct && !built) return null;
        let methods = router.methods ?? ["*"];
        for (let next = call.next; next; next = next.next)
          if (next.fn.kind === "member" && next.fn.name === "Methods")
            methods = next.args.map((arg) => this.text(arg, frame));
        return { methods: methods.map((method) => method?.toUpperCase() ?? null), path: direct ? path : "" };
      }
      default:
        return name === "Handle" || name === "HandleFunc" ? pattern(path) : null;
    }
  }

  /** Whether `Path("/x")` came before: `r.PathPrefix("/static/").Handler(files)` serves a tree, not a route. */
  private hasPath({ fn }: Call): boolean {
    for (let at = fn; at.kind === "member" && at.of.kind === "call"; at = at.of.fn)
      if (at.of.fn.kind === "member" && at.of.fn.name === "Path") return true;
    return false;
  }

  private handlerName(handler: Expr | undefined, file: GoFile): { controller: string; handler: string } {
    const own = { controller: file.packageName, handler: "" };
    switch (handler?.kind) {
      case "name":
        return { ...own, handler: handler.name };
      case "imported":
        return {
          controller:
            this.packages.get(this.packageDir(handler.pkg, handler.dir) ?? "")?.name ??
            handler.pkg.replace(/^.*\//, ""),
          handler: handler.name,
        };
      case "member": {
        const type = this.typeOf(handler.of);
        const pkg = type?.dir ? this.packages.get(type.dir)?.name : undefined;
        return { controller: type?.name && pkg ? `${pkg}.${type.name}` : file.packageName, handler: handler.name };
      }
      // `s.handleUsers()` returns the handler; middleware and `http.HandlerFunc` take it.
      case "call": {
        const { fn, args } = handler;
        const inner = args.at(-1);
        return this.handlerName(inner && this.isHandler(inner) ? inner : fn, file);
      }
      default:
        return own;
    }
  }

  /** Whether an argument is the handler a middleware wraps, and not a value a handler is made from. */
  private isHandler(expr: Expr): boolean {
    if (expr.kind === "member") return !this.field(this.typeOf(expr.of), expr.name);
    if (expr.kind === "name" || expr.kind === "imported") return !this.variable(expr);
    return expr.kind === "call" || expr.kind === "func";
  }

  /** A string known without running the program. */
  private text(expr: Expr | undefined, frame: Frame | null = null, depth = 0): string | null {
    if (!expr || depth > MAX_DEPTH) return null;
    switch (expr.kind) {
      case "string":
        return expr.value;
      case "concat": {
        const left = this.text(expr.left, frame, depth + 1);
        const right = left === null ? null : this.text(expr.right, frame, depth + 1);
        return right === null ? null : left + right;
      }
      case "local": {
        const { param, values } = expr.variable;
        const passed = param && argument(param, frame);
        if (passed) {
          this.note(passed.by);
          return this.text(passed.arg, passed.frame, depth + 1);
        }
        return param || values.length !== 1 ? null : this.text(values[0], frame, depth + 1);
      }
      case "name":
        return this.text(this.packages.get(expr.dir)?.consts.get(expr.name), null, depth + 1);
      case "imported": {
        if (expr.pkg === "net/http") return /^Method[A-Z]/.test(expr.name) ? expr.name.slice(6).toUpperCase() : null;
        const dir = this.packageDir(expr.pkg, expr.dir);
        return dir === null ? null : this.text(this.packages.get(dir)?.consts.get(expr.name), null, depth + 1);
      }
      case "element": {
        if (expr.index) return null;
        const item = this.item.get(expr);
        if (item) {
          if (item.by) this.note(item.by);
          return this.text(item.value, item.frame, depth + 1);
        }
        const items = this.itemsOf(expr.of, frame);
        if (items) this.ranged ??= { element: expr, items };
        return null;
      }
      default:
        return null;
    }
  }

  /** The items of a list written out in the code; null when some may only be known at runtime. */
  private itemsOf(list: Expr, frame: Frame | null, by: Frame | null = null, depth = 0): Item[] | null {
    if (depth > MAX_DEPTH) return null;
    if (list.kind === "list") return list.items.map((value) => ({ value, frame, by }));
    let values: Expr[] = [];
    if (list.kind === "local") {
      const { param } = list.variable;
      const passed = param && argument(param, frame);
      if (passed) return passed.arg ? this.itemsOf(passed.arg, passed.frame, passed.by, depth + 1) : null;
      if (!param) ({ values } = list.variable);
    } else if (list.kind === "name" || list.kind === "imported") {
      values = this.variable(list)?.values ?? [];
      frame = null;
    }
    return values.length === 1 ? this.itemsOf(values[0]!, frame, by, depth + 1) : null;
  }

  private startReading() {
    this.ranged = null;
    this.givenBy = null;
  }

  private note(by: Frame) {
    for (let at: Frame | null = by; at; at = at.outer) if (at === this.givenBy) return;
    this.givenBy = by;
  }
}

interface Registered {
  framework: GoFramework;
  method: string;
  url: string;
  matchUrl?: string;
  /** The call its path was given in, when that isn't the registration itself. */
  at?: Call;
}

/** An item of a list, where it is to be read, and the call that handed the list on. */
interface Item {
  value: Expr;
  frame: Frame | null;
  by: Frame | null;
}

interface Callees {
  funcs: Func[];
  certain: boolean;
}

/** `find` once for `key`; `pending` is the answer while it is being found. */
function remember<T>(known: Map<object, T>, key: object, pending: T, find: () => T): T {
  const found = known.get(key);
  if (found !== undefined) return found;
  known.set(key, pending);
  const value = find();
  known.set(key, value);
  return value;
}

/** The same for each mention of a local variable. */
const identity = (expr: Expr): object => (expr.kind === "local" ? expr.variable : expr);

/** Without repeats, as the ways through a function's branches often lead to one router. */
function distinct(routers: Router[]): Router[] {
  const found: Router[] = [];
  for (const router of routers) {
    const same = (other: Router) =>
      other.base === router.base &&
      other.prefix === router.prefix &&
      other.framework === router.framework &&
      other.route === router.route &&
      `${other.methods}` === `${router.methods}`;
    if (!found.some(same)) found.push(router);
    if (found.length === MAX_ROUTERS) break;
  }
  return found;
}

interface Served {
  router: Router;
  stripped: string | null;
}

/** What a parameter stands for in the call being looked into, and where that is to be read. */
function argument({ func, index }: { func: Func; index: number }, frame: Frame | null) {
  for (let at = frame; at; at = at.outer) if (at.func === func) return { arg: at.args[index], frame: at.outer, by: at };
  return null;
}

/** What a value from outside the function is in the calls that lead to it. */
function given(expr: Expr | undefined, frame: Frame | null): Expr | undefined {
  while (expr?.kind === "local" && expr.variable.param) {
    const passed = argument(expr.variable.param, frame);
    if (!passed) break;
    ({ arg: expr, frame } = passed);
  }
  return expr;
}

const takes = ({ params, variadic }: Func, args: number) =>
  variadic ? args >= params.length - 1 : args === params.length;

/** A look into a call of `func`; null when it is already being looked into. */
function enter(func: Func, call: Call, outer: Frame | null): Frame | null {
  for (let at = outer; at; at = at.outer) if (at.func === func) return null;
  let { args } = call;
  const last = func.params.length - 1;
  if (func.variadic && !call.spread) args = [...args.slice(0, last), { kind: "list", items: args.slice(last) }];
  return { func, args, call, outer, evaluated: new Map(), served: new Map() };
}

/** By its declared type, so that calls that have nothing to do with routers are not looked into. */
const returnsRouter = ({ results }: Func, index: number) =>
  frameworkOf(results[index] ?? null) !== null || isHandlerType(results[index]);

const isHandlerType = (type: TypeRef | null | undefined) =>
  type?.pkg === "net/http" && (type.name === "Handler" || type.name === "HandlerFunc");

const DEFAULT_MUX: Router = { framework: "net/http", base: null, prefix: "" };

function frameworkOfPackage(pkg: string | null): GoFramework | null {
  if (pkg === "net/http") return pkg;
  if (pkg === "github.com/gin-gonic/gin") return "Gin";
  if (pkg === "github.com/gorilla/mux") return "Gorilla";
  return pkg && /^github\.com\/go-chi\/chi(?:\/v\d+)?$/.test(pkg) ? "Chi" : null;
}

const ROUTER_TYPES: Record<GoFramework, string[]> = {
  "net/http": ["ServeMux"],
  Gin: ["Engine", "RouterGroup", "IRouter", "IRoutes"],
  Chi: ["Router", "Mux"],
  Gorilla: ["Router"],
};

function frameworkOf(type: TypeRef | null): GoFramework | null {
  const framework = frameworkOfPackage(type?.pkg ?? null);
  return framework && ROUTER_TYPES[framework].includes(type!.name) ? framework : null;
}

function constructed(pkg: string, name: string): GoFramework | null {
  const framework = frameworkOfPackage(pkg);
  const constructors = {
    "net/http": ["NewServeMux"],
    Gin: ["New", "Default"],
    Chi: ["NewRouter", "NewMux"],
    Gorilla: ["NewRouter"],
  };
  return framework && constructors[framework].includes(name) ? framework : null;
}

/** `var mux http.ServeMux` is ready to use; a nil pointer or interface is not a router. */
function zeroValue(type: TypeRef | null, base: object): Router[] {
  const framework =
    type && !type.pointer && (type.name === "ServeMux" || type.name === "Router") ? frameworkOf(type) : null;
  return framework && framework !== "Chi" ? [{ framework, base, prefix: "" }] : [];
}

const within = (router: Router, path: string | null): Router => ({
  ...router,
  prefix: router.prefix === null || path === null ? null : joinPath(router.framework, router.prefix, path),
});

const joined = (before: string | null, prefix: string | null) =>
  before === null || prefix === null ? null : before.replace(/\/$/, "") + prefix;

/** `[METHOD ][HOST]/path` of `ServeMux`; Chi's `Handle` takes a method too. */
function pattern(text: string | null): { methods: string[]; path: string | null } {
  const match = /^(?:([A-Z]+)[ \t]+)?[^/\s]*(\/.*)$/.exec(text ?? "");
  return { methods: [match?.[1] ?? "*"], path: match?.[2] ?? null };
}

/** Joins as the framework does: they differ in what becomes of the slash between and at the end. */
function joinPath(framework: GoFramework, prefix: string, path: string): string {
  if (framework === "Chi") return path === "/" && prefix ? prefix : prefix.replace(/\/$/, "") + path;
  if (framework !== "Gin") return prefix.replace(/\/$/, "") + path;
  if (!path) return prefix;
  return `${prefix}/${path}`.replace(/\/{2,}/g, "/");
}

/** Completion and request generation keep the parameter name, even when it spans several segments. */
function catchAll(framework: GoFramework, path: string): boolean {
  switch (framework) {
    case "net/http":
      return /\/\{[^/{}]+\.\.\.\}$/.test(path);
    case "Gin":
      return /\/\*[^/]+$/.test(path);
    case "Chi":
      return path.endsWith("/*");
    case "Gorilla":
      return /\/\{[^/{}:]+:\.\*\}$/.test(path);
  }
}

/** Path parameters as `{name}`; an unnamed wildcard stays `*`. */
function normalize(framework: GoFramework, url: string): string {
  if (framework === "Gin")
    return url.replace(/\\:|[:*]([^/]+)/g, (text, name?: string) => (name ? `{${name}}` : text.slice(1))) || "/";
  return (
    url
      .replace("{$}", "")
      // The regular expression may have braces: `{id:[0-9]{3}}`.
      .replace(/\{([^{}:]+?)(?:\.\.\.|:(?:[^{}]|\{[^{}]*\})*)?\}/g, (_, name: string) => `{${name.trim()}}`) || "/"
  );
}

function append<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

function common(a: string[], b: string[]): number {
  let count = 0;
  while (count < a.length && count < b.length && a[count] === b[count]) count++;
  return count;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineAt(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}
