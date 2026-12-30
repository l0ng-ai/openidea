/**
 * Django REST Framework routers: `DefaultRouter` / `SimpleRouter` registrations and the
 * ViewSet actions they expose (standard CRUD, mixins and `@action` methods). `djangoRoutes`
 * calls `routesFor` when a URLconf wires `router.urls`.
 */
import {
  callArgs,
  closing,
  expression,
  lineStarts,
  moduleFinder,
  normalizePath,
  position,
  statementEnd,
  type FindModule,
  type PythonFile,
  type PythonRoute,
  type Span,
} from "./routes";

type StringOf = (file: PythonFile, span: Span) => string | null;
type ValuesOf = (file: PythonFile, span: Span) => string[] | null;

type RouterKind = "DefaultRouter" | "SimpleRouter";

interface RouterDecl {
  file: PythonFile;
  name: string;
  kind: RouterKind;
  trailingSlash: boolean;
}

interface ActionDecorator {
  detail: boolean;
  methods: string[] | null;
  urlPath: string | null;
}

interface MethodInfo {
  name: string;
  offset: number;
  action: ActionDecorator | null;
}

interface ClassInfo {
  file: PythonFile;
  name: string;
  bases: string[];
  methods: Map<string, MethodInfo>;
  lookupField: string | null;
  lookupUrlKwarg: string | null;
}

interface ResolvedAction {
  name: string;
  methods: string[];
  detail: boolean;
  urlPath: string;
  def: { file: PythonFile; offset: number } | null;
}

interface CollectedActions {
  isViewSet: boolean;
  actions: Map<string, ResolvedAction>;
  lookupField: string;
  lookupUrlKwarg: string | null;
}

interface Registration {
  router: RouterDecl;
  prefix: string;
  viewset: ClassInfo;
  file: PythonFile;
  offset: number;
}

const STANDARD_ACTIONS: Record<string, { method: string; detail: boolean }> = {
  list: { method: "GET", detail: false },
  create: { method: "POST", detail: false },
  retrieve: { method: "GET", detail: true },
  update: { method: "PUT", detail: true },
  partial_update: { method: "PATCH", detail: true },
  destroy: { method: "DELETE", detail: true },
};

const MIXIN_ACTIONS: Record<string, string[]> = {
  ListModelMixin: ["list"],
  CreateModelMixin: ["create"],
  RetrieveModelMixin: ["retrieve"],
  UpdateModelMixin: ["update", "partial_update"],
  DestroyModelMixin: ["destroy"],
};

const VIEWSET_BASES = new Set(["ModelViewSet", "ReadOnlyModelViewSet", "ViewSet", "GenericViewSet", "ViewSetMixin"]);

const ROUTERS = new Set<RouterKind>(["DefaultRouter", "SimpleRouter"]);

const routerKey = (router: RouterDecl) => `${router.file.source.path}\0${router.name}`;

/** `from .views import UserViewSet as UVS`: the name the import binds to its original name. */
function importedName(file: PythonFile, dotted: string): string {
  const parts = dotted.split(".");
  const bound = file.imports.get(parts[0]!);
  if (!bound) return dotted;
  if (bound.name) return [bound.name, ...parts.slice(1)].join(".");
  return parts.slice(1).join(".") || parts[0]!;
}

/** The module and class name a dotted expression names (`views.UserViewSet`, an imported alias). */
function expandName(file: PythonFile, dotted: string): { module: string; name: string } | null {
  if (!/^[\w.]+$/.test(dotted)) return null;
  const parts = dotted.split(".");
  if (parts.some((part) => !part)) return null;
  const head = parts[0]!;
  const bound = file.imports.get(head);
  if (bound) {
    if (bound.name) {
      if (parts.length === 1) return { module: bound.module, name: bound.name };
      return {
        module: [bound.module, bound.name, ...parts.slice(1, -1)].filter(Boolean).join("."),
        name: parts.at(-1)!,
      };
    }
    return { module: [bound.module, ...parts.slice(1, -1)].filter(Boolean).join("."), name: parts.at(-1)! };
  }
  return { module: parts.slice(0, -1).join("."), name: parts.at(-1)! };
}

/** Splits a class header's base list at top-level commas. */
function splitBases(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      out.push(text.slice(from, i));
      from = i + 1;
    }
  }
  out.push(text.slice(from));
  return out.map((base) => base.trim()).filter((base) => base && !base.includes("=") && !base.startsWith("*"));
}

/** The end of the statement starting at `from`, as a line start (past the newline). */
function nextLine(code: string, from: number): number {
  const newline = code.indexOf("\n", from);
  return newline < 0 ? code.length : newline + 1;
}

/** Whether `@action` (also `decorators.action`, or imported under an alias) decorates the method. */
function isActionDecorator(file: PythonFile, callee: string): boolean {
  const name = importedName(file, callee);
  return name === "action" || name.endsWith(".action");
}

function parseActionDecorator(
  file: PythonFile,
  at: number,
  end: number,
  valueOf: StringOf,
  valuesOf: ValuesOf,
): ActionDecorator | null {
  const text = file.code.slice(at, end);
  const callee = /^@[ \t]*([\w.]+)/.exec(text)?.[1];
  if (!callee || !isActionDecorator(file, callee)) return null;
  const open = text.indexOf("(", callee.length);
  if (open < 0) return { detail: false, methods: ["GET"], urlPath: null };
  const { positional, named } = callArgs(file.code, at + open);
  const methodsSpan = named.get("methods") ?? positional[0];
  const detailSpan = named.get("detail") ?? positional[1];
  const urlPathSpan = named.get("url_path") ?? positional[2];
  const detail = detailSpan ? /^(?:True|1)$/.test(expression(file.code, detailSpan)) : false;
  let methods: string[] | null = ["GET"];
  if (methodsSpan) {
    if (expression(file.code, methodsSpan) === "None") methods = ["GET"];
    else {
      const values = valuesOf(file, methodsSpan);
      methods = values ? values.map((method) => method.toUpperCase()) : null;
    }
  }
  const urlPath = urlPathSpan ? valueOf(file, urlPathSpan) : null;
  return { detail, methods, urlPath };
}

/** Top-level classes of a file, with their bases, methods and `@action` decorators. */
function parseClasses(file: PythonFile, valueOf: StringOf, valuesOf: ValuesOf): Map<string, ClassInfo> {
  const classes = new Map<string, ClassInfo>();
  const { code } = file;
  for (const m of code.matchAll(/^class[ \t]+(\w+)/gm)) {
    const name = m[1]!;
    const nameEnd = m.index + m[0].length;
    // The `:` that ends the class header, past a base list that may span lines.
    let depth = 0;
    let headerEnd = -1;
    for (let i = nameEnd; i < code.length; i++) {
      const c = code[i]!;
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      else if (c === ":" && depth === 0) {
        headerEnd = i;
        break;
      } else if (c === "\n" && depth === 0) break;
    }
    if (headerEnd < 0) continue;
    const open = code.indexOf("(", nameEnd);
    const close = open >= 0 && open < headerEnd ? closing(code, open) : -1;
    const bases = open >= 0 && close > open && close < headerEnd ? splitBases(code.slice(open + 1, close)) : [];
    const info: ClassInfo = {
      file,
      name,
      bases,
      methods: new Map(),
      lookupField: null,
      lookupUrlKwarg: null,
    };
    classes.set(name, info);
    // A top-level class ends at the next column-0 statement.
    const bodyStart = nextLine(code, headerEnd);
    const rest = code.slice(bodyStart);
    const nextTop = /^(?:class|def|async[ \t]+def|@|from|import|[A-Za-z_]\w*)/m.exec(rest);
    const bodyEnd = nextTop ? bodyStart + nextTop.index : code.length;
    let memberIndent: number | null = null;
    let pending: ActionDecorator[] = [];
    let pos = bodyStart;
    while (pos < bodyEnd) {
      const newline = code.indexOf("\n", pos);
      const lineEnd = newline < 0 || newline > bodyEnd ? bodyEnd : newline;
      const line = code.slice(pos, lineEnd);
      if (!line.trim()) {
        pos = lineEnd + 1;
        continue;
      }
      const indent = /^[ \t]*/.exec(line)![0].length;
      if (memberIndent === null) memberIndent = indent;
      if (indent === memberIndent) {
        const trimmed = line.slice(indent);
        if (trimmed.startsWith("@")) {
          const at = pos + indent;
          const end = Math.min(bodyEnd, statementEnd(code, at));
          const action = parseActionDecorator(file, at, end, valueOf, valuesOf);
          if (action) pending.push(action);
          pos = nextLine(code, end);
          continue;
        }
        const def = /^(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(/.exec(trimmed);
        if (def) {
          const methodName = def[1]!;
          info.methods.set(methodName, { name: methodName, offset: pos + indent, action: pending.at(-1) ?? null });
          pending = [];
        } else {
          const field = /^(lookup_field|lookup_url_kwarg)[ \t]*(?::[^=\n]+)?=[ \t]*/.exec(trimmed);
          if (field) {
            const start = pos + indent + field[0].length;
            const end = Math.min(bodyEnd, statementEnd(code, start));
            const value = valueOf(file, [start, end]);
            if (value) {
              if (field[1] === "lookup_field") info.lookupField = value;
              else info.lookupUrlKwarg = value;
            }
          }
          pending = [];
        }
      }
      pos = lineEnd + 1;
    }
  }
  return classes;
}

/** Whether a router declaration passes `trailing_slash=False` (positionally or by keyword). */
function trailingSlashOf(file: PythonFile, name: string): boolean {
  const pattern = String.raw`^[ \t]*${name}[ \t]*(?::[^=\n]*)?=[ \t]*[\w.]+[ \t]*\(`;
  const declaration = new RegExp(pattern, "m").exec(file.code);
  if (!declaration) return true;
  const open = declaration.index + declaration[0].length - 1;
  const { positional, named } = callArgs(file.code, open);
  const span = named.get("trailing_slash") ?? positional[0];
  return !span || !/^(?:False|0)$/.test(expression(file.code, span));
}

/**
 * The DRF routers, ViewSets and registrations of a project, read lazily. `routesFor` returns
 * the routes `router.urls` contributes under a URLconf prefix, or null when the receiver is
 * not a DRF router. With `only`, only routes attributed to that file are returned.
 */
export function createDrf(
  files: readonly PythonFile[],
  valueOf: StringOf,
  valuesOf: ValuesOf,
  only?: string,
  finder: FindModule = moduleFinder(files),
) {
  const classesByFile = new Map<PythonFile, Map<string, ClassInfo>>();
  const actionCache = new Map<string, CollectedActions>();
  const lineCache = new Map<PythonFile, number[]>();
  const routersByFile = new Map<PythonFile, Map<string, RouterDecl>>();
  let registrations: Map<string, Registration[]> | null = null;

  const classesOf = (file: PythonFile): Map<string, ClassInfo> => {
    let classes = classesByFile.get(file);
    if (!classes) {
      classes = parseClasses(file, valueOf, valuesOf);
      classesByFile.set(file, classes);
    }
    return classes;
  };

  const classIn = (file: PythonFile | undefined, name: string): ClassInfo | undefined =>
    file ? classesOf(file).get(name) : undefined;

  const findClass = (file: PythonFile, dotted: string): ClassInfo | undefined => {
    const expanded = expandName(file, dotted);
    if (!expanded) return undefined;
    if (expanded.module) return classIn(finder(expanded.module, file).files.at(0), expanded.name);
    return classIn(file, expanded.name);
  };

  const resolveRouterKind = (file: PythonFile, dotted: string, seen = new Set<string>()): RouterKind | null => {
    const expanded = expandName(file, dotted);
    if (!expanded) return null;
    const owner = expanded.module ? finder(expanded.module, file).files.at(0) : file;
    const cls = classIn(owner, expanded.name);
    if (cls) {
      const key = `${cls.file.source.path}\0${cls.name}`;
      if (seen.has(key)) return null;
      seen.add(key);
      for (const base of cls.bases) {
        const kind = resolveRouterKind(cls.file, base, seen);
        if (kind) return kind;
      }
      return null;
    }
    return ROUTERS.has(expanded.name as RouterKind) ? (expanded.name as RouterKind) : null;
  };

  const declsOf = (file: PythonFile): Map<string, RouterDecl> => {
    let decls = routersByFile.get(file);
    if (!decls) {
      decls = new Map();
      for (const name of file.instances.keys()) {
        const expression = file.instances.get(name)!;
        const kind = resolveRouterKind(file, expression);
        if (!kind) continue;
        decls.set(name, { file, name, kind, trailingSlash: trailingSlashOf(file, name) });
      }
      routersByFile.set(file, decls);
    }
    return decls;
  };

  const declOf = (file: PythonFile | undefined, name: string): RouterDecl | undefined =>
    file ? declsOf(file).get(name) : undefined;

  const resolveRouter = (file: PythonFile, dotted: string): RouterDecl | undefined => {
    if (/^\w+$/.test(dotted)) {
      const own = declOf(file, dotted);
      if (own) return own;
    }
    const expanded = expandName(file, dotted);
    if (!expanded) return undefined;
    const owner = expanded.module ? finder(expanded.module, file).files.at(0) : file;
    return declOf(owner, expanded.name);
  };

  const resolveViewSet = (file: PythonFile, dotted: string): ClassInfo | undefined => findClass(file, dotted);

  const resolveBase = (file: PythonFile, base: string): { classInfo?: ClassInfo; drfName?: string } | null => {
    const expanded = expandName(file, base);
    if (!expanded) return null;
    const owner = expanded.module ? finder(expanded.module, file).files.at(0) : file;
    const cls = classIn(owner, expanded.name);
    if (cls) return { classInfo: cls };
    if (VIEWSET_BASES.has(expanded.name) || MIXIN_ACTIONS[expanded.name]) return { drfName: expanded.name };
    return null;
  };

  const addStandard = (actions: Map<string, ResolvedAction>, names: string[]): void => {
    for (const name of names) {
      const standard = STANDARD_ACTIONS[name];
      if (!standard) continue;
      actions.set(name, {
        name,
        methods: [standard.method],
        detail: standard.detail,
        urlPath: "",
        def: null,
      });
    }
  };

  const collect = (info: ClassInfo, seen = new Set<string>()): CollectedActions => {
    const key = `${info.file.source.path}\0${info.name}`;
    const cached = actionCache.get(key);
    if (cached) return cached;
    if (seen.has(key)) return { isViewSet: false, actions: new Map(), lookupField: "pk", lookupUrlKwarg: null };
    seen.add(key);
    const actions = new Map<string, ResolvedAction>();
    let isViewSet = false;
    let lookupField = info.lookupField;
    let lookupUrlKwarg = info.lookupUrlKwarg;
    for (const base of info.bases) {
      const resolved = resolveBase(info.file, base);
      if (!resolved) continue;
      if (resolved.classInfo) {
        const inherited = collect(resolved.classInfo, seen);
        if (inherited.isViewSet) isViewSet = true;
        for (const [name, action] of inherited.actions) if (!actions.has(name)) actions.set(name, action);
        if (!lookupField && inherited.lookupField) lookupField = inherited.lookupField;
        if (!lookupUrlKwarg && inherited.lookupUrlKwarg) lookupUrlKwarg = inherited.lookupUrlKwarg;
        continue;
      }
      const drfName = resolved.drfName!;
      if (drfName === "ModelViewSet") {
        isViewSet = true;
        addStandard(actions, Object.keys(STANDARD_ACTIONS));
      } else if (drfName === "ReadOnlyModelViewSet") {
        isViewSet = true;
        addStandard(actions, ["list", "retrieve"]);
      } else if (drfName === "ViewSet" || drfName === "GenericViewSet" || drfName === "ViewSetMixin") {
        isViewSet = true;
      } else if (MIXIN_ACTIONS[drfName]) {
        addStandard(actions, MIXIN_ACTIONS[drfName]!);
      }
    }
    for (const method of info.methods.values()) {
      const action = method.action;
      if (action) {
        if (!action.methods?.length) continue;
        actions.set(method.name, {
          name: method.name,
          methods: action.methods,
          detail: action.detail,
          urlPath: action.urlPath ?? method.name,
          def: { file: info.file, offset: method.offset },
        });
      } else if (STANDARD_ACTIONS[method.name]) {
        const standard = STANDARD_ACTIONS[method.name]!;
        actions.set(method.name, {
          name: method.name,
          methods: [standard.method],
          detail: standard.detail,
          urlPath: "",
          def: { file: info.file, offset: method.offset },
        });
      } else {
        actions.delete(method.name);
      }
    }
    seen.delete(key);
    const result = { isViewSet, actions, lookupField: lookupField ?? "pk", lookupUrlKwarg };
    actionCache.set(key, result);
    return result;
  };

  const onlyFile = only === undefined ? undefined : files.find((f) => f.source.path === only);
  let onlyMethods: boolean | undefined;
  /** Whether the filtered file defines class methods that viewsets registered elsewhere may inherit. */
  const onlyHasMethods = (): boolean => {
    if (onlyMethods === undefined) {
      onlyMethods = onlyFile ? [...classesOf(onlyFile).values()].some((info) => info.methods.size > 0) : false;
    }
    return onlyMethods;
  };

  const ensureRegistrations = (): Map<string, Registration[]> => {
    if (registrations) return registrations;
    registrations = new Map();
    const register = /([\w.]+)\.register[ \t]*\(/g;
    // With `only`, a registration elsewhere can contribute a route of that file only through a
    // method its classes define; otherwise only its own registrations can.
    const scanned = only === undefined || onlyHasMethods() ? files : onlyFile ? [onlyFile] : [];
    for (const file of scanned) {
      for (const m of file.code.matchAll(register)) {
        const router = resolveRouter(file, m[1]!);
        if (!router) continue;
        const open = m.index + m[0].length - 1;
        const { positional, named } = callArgs(file.code, open);
        const prefixSpan = positional[0] ?? named.get("prefix");
        const viewsetSpan = positional[1] ?? named.get("viewset");
        if (!prefixSpan || !viewsetSpan) continue;
        const prefix = valueOf(file, prefixSpan);
        if (prefix === null) continue;
        const viewset = resolveViewSet(file, expression(file.code, viewsetSpan));
        if (!viewset) continue;
        const list = registrations.get(routerKey(router)) ?? [];
        list.push({ router, prefix, viewset, file, offset: m.index });
        registrations.set(routerKey(router), list);
      }
    }
    return registrations;
  };

  const linesOf = (file: PythonFile): number[] => {
    let lines = lineCache.get(file);
    if (!lines) {
      lines = lineStarts(file.source.text);
      lineCache.set(file, lines);
    }
    return lines;
  };

  const routesFor = (file: PythonFile, receiver: string, prefix: string | null): PythonRoute[] | null => {
    const router = resolveRouter(file, receiver);
    if (!router) return null;
    if (prefix === null) return [];
    const registered = ensureRegistrations().get(routerKey(router)) ?? [];
    const routes: PythonRoute[] = [];
    const trailing = router.trailingSlash ? "/" : "";
    for (const registration of registered) {
      if (only !== undefined && registration.file.source.path !== only && !onlyHasMethods()) continue;
      const collected = collect(registration.viewset);
      if (!collected.isViewSet) continue;
      const lookup = collected.lookupUrlKwarg ?? collected.lookupField;
      const base = registration.prefix.replace(/^\/+|\/+$/g, "");
      for (const action of collected.actions.values()) {
        const actionPath = action.urlPath.replace(/^\/+|\/+$/g, "");
        let part: string;
        if (action.detail) {
          part = `${base ? `${base}/` : ""}{${lookup}}${actionPath ? `/${actionPath}` : ""}${trailing}`;
        } else {
          const path = [base, actionPath].filter(Boolean).join("/");
          part = path ? `${path}${trailing}` : "";
        }
        const url = normalizePath(`/${prefix}${part}`);
        const where = action.def ?? { file: registration.file, offset: registration.offset };
        if (only !== undefined && where.file.source.path !== only) continue;
        const at = position(linesOf(where.file), where.offset);
        for (const method of action.methods) {
          routes.push({
            framework: "Django",
            method,
            url,
            module: registration.viewset.file.module,
            handler: `${registration.viewset.name}.${action.name}`,
            path: where.file.source.path,
            rel: where.file.source.rel,
            ...at,
          });
        }
      }
    }
    return routes;
  };

  return { routesFor };
}
