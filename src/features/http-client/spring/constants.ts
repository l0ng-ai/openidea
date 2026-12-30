/**
 * Constants that mapping paths take from other classes: `Paths.API + "/orders"`,
 * statically imported ones and those of a superclass. Their classes are found by
 * file name in the index (else, when imported, in the dependency jars), read and kept until
 * a Java / Kotlin file or the project's dependencies change.
 */
import { call, commands, nextRequestId } from "@/platform/ipc";
import type { RequestId } from "@/bindings";
import { Constants, composedMapping, type ExternalConstant, type MetaResolver } from "./endpoints";
import { allClasses, parseSource, type Expr, type SourceFile } from "./source";

export interface ConstantFiles {
  /** The project's files called `name`. */
  filesNamed(name: string): Promise<string[]>;
  read(path: string): Promise<string | null>;
  /** The constants of library class `fqn` (a dependency jar's) as Java source, null when no library has it. Those of one `resolution` share a list of the libraries. */
  libraryClass?(fqn: string, resolution: RequestId): Promise<string | null>;
}

const EXTENSIONS = [".java", ".kt"];
/** Classes looked up per pool, and how many hops from a controller to a constant's class. */
const MAX_CLASSES = 256;
const MAX_DEPTH = 3;
/** Annotations looked up per pool, on top of the classes: they never take a constant's place. */
const MAX_ANNOTATIONS = 128;
/** Qualifiers Spring and the JDK own: never project classes. */
const LIBRARY = new Set(["MediaType", "RequestMethod", "HttpMethod", "HttpHeaders", "HttpStatus", "String", "Integer"]);

/** Standard annotations that never compose a route mapping: never looked up in jars. */
const KNOWN_ANNOTATIONS = new Set([
  "RequestMapping",
  "GetMapping",
  "PostMapping",
  "PutMapping",
  "DeleteMapping",
  "PatchMapping",
  "RestController",
  "Controller",
  "FeignClient",
  "RequestParam",
  "RequestHeader",
  "RequestBody",
  "PathVariable",
  "AliasFor",
  "Target",
  "Retention",
  "Documented",
  "Inherited",
  "Repeatable",
  "Override",
  "Deprecated",
  "SuppressWarnings",
  "Component",
  "Service",
  "Repository",
  "Configuration",
  "Bean",
  "Autowired",
  "Qualifier",
  "Value",
  "Valid",
  "Validated",
  "NotNull",
  "Nullable",
  "JsonIgnore",
  "JsonProperty",
  "Data",
  "Getter",
  "Setter",
  "Builder",
  "Slf4j",
  "AllArgsConstructor",
  "NoArgsConstructor",
  "RequiredArgsConstructor",
  "Path",
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
  "TRACE",
  "Consumes",
  "Produces",
  "ApplicationPath",
  "Provider",
  "NameBinding",
  "PreMatching",
  "Priority",
  "HttpMethod",
  "QueryParam",
  "PathParam",
  "HeaderParam",
  "CookieParam",
  "FormParam",
  "MatrixParam",
  "BeanParam",
  "Context",
  "DefaultValue",
  "Encoded",
  "Suspended",
  "Get",
  "Post",
  "Put",
  "Delete",
  "Patch",
  "Head",
  "Options",
  "Trace",
]);

/** Annotation uses in a file's classes and methods, as simple and qualified names. */
function annotationUsages(file: SourceFile): { name: string; qualified?: string }[] {
  const out = new Map<string, string | undefined>();
  for (const cls of allClasses(file)) {
    for (const a of [...cls.annotations, ...cls.methods.flatMap((m) => m.annotations)]) {
      if (!out.has(a.name)) out.set(a.name, a.qualifiedName);
    }
  }
  return [...out].map(([name, qualified]) => ({ name, ...(qualified ? { qualified } : {}) }));
}

const isClassName = (s: string | undefined): s is string => !!s && /^[A-Z]/.test(s);
const simpleType = (t: string) => t.replace(/<.*$/, "").replace(/\(.*$/, "").trim().split(".").pop() ?? "";

/** `C` of `a.b.C.NAME` / `a.b.C.*` (a static import; the parser drops the `static`). */
function staticImportClass(imp: string): string | null {
  const parts = imp.split(".");
  const owner = parts[parts.length - 2];
  return parts.length >= 3 && isClassName(owner) ? owner : null;
}

/** Classes whose constants `file` can use without naming the class. */
function inheritedClasses(file: SourceFile): string[] {
  const out = new Set<string>();
  for (const imp of file.imports) {
    const c = staticImportClass(imp);
    if (c) out.add(c);
  }
  for (const c of allClasses(file)) if (c.superclass) out.add(simpleType(c.superclass));
  return [...out].filter(isClassName);
}

/** Qualifiers of `expr` (`Paths` of `Paths.ROOT`); `members` gets those following another one (`V1` of `Paths.V1.USERS`). */
function qualifiers(expr: Expr, out: Set<string>, members?: Set<string>) {
  for (let i = 0; i + 2 < expr.length; i++) {
    const [a, dot, b] = [expr[i]!, expr[i + 1]!, expr[i + 2]!];
    if (a.kind === "id" && dot.kind === "p" && dot.text === "." && b.kind === "id" && isClassName(a.text)) {
      const before = expr[i - 1];
      (members && before?.kind === "p" && before.text === "." ? members : out).add(a.text);
    }
  }
}

/** Expressions in annotations and constant initializers. */
function expressions(file: SourceFile): Expr[] {
  const out: Expr[] = [];
  for (const c of allClasses(file)) {
    for (const a of [...c.annotations, ...c.methods.flatMap((m) => m.annotations)]) out.push(...a.args.values());
    for (const f of c.fields) if (f.init) out.push(f.init);
  }
  for (const f of file.fields) if (f.init) out.push(f.init);
  return out;
}

/** Classes `file` takes constants from: qualifiers in annotations and constant initializers, and the inherited ones. */
export function referencedClasses(file: SourceFile): string[] {
  let found = referenced.get(file);
  if (!found) referenced.set(file, (found = findReferencedClasses(file)));
  return found;
}
const referenced = new WeakMap<SourceFile, string[]>();

function findReferencedClasses(file: SourceFile): string[] {
  const out = new Set(inheritedClasses(file));
  for (const expr of expressions(file)) qualifiers(expr, out);
  const own = new Set(allClasses(file).map((c) => c.name));
  return [...out].filter((c) => !own.has(c) && !LIBRARY.has(c));
}

/** Whether `file` names class `name` only after another class (`Paths.V1.USERS`): a member, not a class of a package. */
function onlyMember(file: SourceFile, name: string): boolean {
  const [heads, members] = [new Set<string>(), new Set<string>()];
  for (const expr of expressions(file)) qualifiers(expr, heads, members);
  return members.has(name) && !heads.has(name);
}

export class ConstantPool {
  /** Class name → constants of its file; `null` when no project file declares it. */
  private readonly classes = new Map<string, Constants | null>();
  /** Class name → its file, when it was found, and the walk that found it and looks up the classes it uses. */
  private readonly sources = new Map<string, { file: SourceFile; at: number; walk: Promise<unknown> }>();
  private found = 0;
  private readonly walks = new Set<Promise<unknown>>();
  private readonly pending = new Map<string, Promise<SourceFile | null>>();
  private readonly resolving = new Set<string>();
  private readonly libraryFiles = new WeakSet<SourceFile>();
  private readonly libraryConstants = new WeakSet<Constants>();
  /** Simple and qualified class names → the file declaring them, for composing annotations. */
  private readonly declarations = new Map<string, SourceFile>();
  private readonly annotationConstants = new WeakMap<SourceFile, Constants>();
  private annotationLookups = 0;

  constructor(private readonly files: ConstantFiles) {}

  /** Resolves a custom annotation from its declaration, in project sources or dependency jars. */
  metaResolver(): MetaResolver {
    return (_file, annotation) => {
      const file =
        (annotation.qualifiedName && this.declarations.get(annotation.qualifiedName)) ||
        this.declarations.get(annotation.name);
      if (!file) return null;
      const cls = allClasses(file).find((c) => c.isAnnotation && c.name === annotation.name);
      if (!cls) return null;
      let constants = this.annotationConstants.get(file);
      if (!constants) {
        constants = new Constants(file, this.resolverFor(file));
        this.annotationConstants.set(file, constants);
      }
      return composedMapping(cls, constants);
    };
  }

  /** Registers every class a parsed file declares, so annotations can find their declarations. */
  private remember(file: SourceFile) {
    for (const cls of allClasses(file)) {
      this.declarations.set(cls.name, file);
      if (file.packageName) this.declarations.set(`${file.packageName}.${cls.name}`, file);
    }
  }

  /** Resolves the constants `file` takes from classes loaded so far. */
  resolverFor(file: SourceFile): ExternalConstant {
    const inherited = inheritedClasses(file);
    return (qualifier, name) => {
      for (const owner of qualifier ? [qualifier] : inherited) {
        const key = `${owner}.${name}`;
        const constants = this.classes.get(owner);
        if (!constants || this.resolving.has(key)) continue;
        this.resolving.add(key);
        try {
          const v = constants.named(name);
          if (v != null) return v;
        } finally {
          this.resolving.delete(key);
        }
      }
      return null;
    };
  }

  /**
   * Loads the classes `files` take constants from, and theirs in turn; true when one of them is now known:
   * call it again then, as another call may still be looking up the rest.
   */
  async load(files: readonly SourceFile[]): Promise<boolean> {
    const since = this.found;
    let end = () => {};
    const walk = new Promise<void>((resolve) => (end = resolve));
    this.walks.add(walk);
    let added: boolean;
    try {
      added = await this.walk(files, walk, nextRequestId());
    } finally {
      this.walks.delete(walk);
      end();
    }
    return added || this.awaitOthers(files, since);
  }

  /** `load` for a caller that looks at the constants only once. */
  async loadAll(files: readonly SourceFile[]): Promise<void> {
    if (await this.load(files)) await this.awaitOthers(files, this.found);
  }

  /** Waits for the classes behind `files` that other calls are still looking up; true when one was found after `since`. */
  private async awaitOthers(files: readonly SourceFile[], since: number): Promise<boolean> {
    let added = false;
    const seen = new Set<string>();
    const queue: { file: SourceFile; walk?: Promise<unknown> }[] = files.map((file) => ({ file }));
    for (const { file, walk } of queue)
      for (const name of referencedClasses(file)) {
        if (seen.has(name)) continue;
        // oxlint-disable-next-line no-await-in-loop -- what a class uses is only known once it is found
        if (!this.classes.has(name) && walk && this.walks.has(walk)) await walk;
        const lookup = this.pending.get(name);
        // oxlint-disable-next-line no-await-in-loop -- as above
        if (lookup) await lookup;
        const source = this.sources.get(name);
        // Another class may lead to a call that still looks it up.
        if (!source) continue;
        seen.add(name);
        added ||= source.at > since;
        queue.push(source);
      }
    return added;
  }

  private async walk(files: readonly SourceFile[], walk: Promise<unknown>, resolution: RequestId): Promise<boolean> {
    let added = false;
    let round = [...files];
    for (let depth = 0; depth < MAX_DEPTH && round.length; depth++) {
      const next: SourceFile[] = [];
      for (const file of round) {
        this.remember(file);
        for (const name of referencedClasses(file)) {
          if (this.classes.has(name) && !this.pending.has(name)) continue;
          if (!this.pending.has(name) && this.classes.size - this.annotationLookups >= MAX_CLASSES) continue;
          const isNew = !this.pending.has(name);
          // oxlint-disable-next-line no-await-in-loop -- lookup seeds classes/pending and the loaded file drives the next breadth-first round
          const loaded = await this.lookup(name, file, walk, resolution);
          if (!loaded) continue;
          added = true;
          if (isNew) next.push(loaded);
        }
        for (const annotation of annotationUsages(file)) {
          const { name, qualified } = annotation;
          if (KNOWN_ANNOTATIONS.has(name)) continue;
          if (this.classes.has(name) || this.pending.has(name)) continue;
          if (this.declarations.has(name) || (qualified && this.declarations.has(qualified))) continue;
          if (this.annotationLookups >= MAX_ANNOTATIONS) continue;
          this.annotationLookups++;
          // oxlint-disable-next-line no-await-in-loop -- a custom route annotation's declaration drives the next round
          const loaded = await this.lookup(name, file, walk, resolution, qualified);
          if (!loaded) continue;
          added = true;
          next.push(loaded);
        }
      }
      round = next;
    }
    return added;
  }

  private lookup(
    name: string,
    from: SourceFile,
    walk: Promise<unknown>,
    resolution: RequestId,
    qualified?: string,
  ): Promise<SourceFile | null> {
    const running = this.pending.get(name);
    if (running) return running;
    this.classes.set(name, null);
    const promise = this.find(name, from, resolution, qualified)
      .then((file) => {
        if (file) {
          this.remember(file);
          const constants = new Constants(file, this.resolverFor(file));
          const fromJar = this.libraryFiles.has(file);
          if (fromJar) this.libraryConstants.add(constants);
          // Nested classes too: `Outer.Inner.NAME` names `Inner`; a project's class replaces one from a jar.
          for (const c of allClasses(file)) {
            const known = this.classes.get(c.name);
            if (c.name === name || !known || (!fromJar && this.libraryConstants.has(known))) {
              this.classes.set(c.name, constants);
              this.sources.set(c.name, { file, at: ++this.found, walk });
            }
          }
        }
        return file;
      })
      .catch(() => null)
      .finally(() => this.pending.delete(name));
    this.pending.set(name, promise);
    return promise;
  }

  /** The file declaring class `name`, preferring the package `from` imports it from, then its own package. */
  private async find(
    name: string,
    from: SourceFile,
    resolution: RequestId,
    qualified?: string,
  ): Promise<SourceFile | null> {
    const imported = qualified ?? from.imports.find((i) => i.endsWith(`.${name}`) || i.includes(`.${name}.`));
    const pkg = imported ? imported.slice(0, imported.indexOf(`.${name}`)) : from.packageName;
    for (const ext of EXTENSIONS) {
      // oxlint-disable-next-line no-await-in-loop -- .java is tried before .kt; stop once an extension has a candidate
      const paths = (await this.files.filesNamed(`${name}${ext}`)).map((p) => p.replace(/\\/g, "/"));
      if (!paths.length) continue;
      const suffix = `/${pkg.replace(/\./g, "/")}/${name}${ext}`;
      const path = paths.find((p) => p.endsWith(suffix)) ?? paths[0]!;
      // oxlint-disable-next-line no-await-in-loop -- a missing or unreadable file falls through to the next candidate
      const text = await this.files.read(path);
      if (text != null) return parseSource(text);
    }
    // No source in the project: a dependency's class it imports (`com.acme.api.ApiConstant`, static imports
    // too). Behind a `*` import, its own package comes first, as in Java (and `request.ts`).
    if (!this.files.libraryClass) return null;
    const wildcards = from.imports.filter((i) => i.endsWith(".*") && !staticImportClass(i)).map((i) => i.slice(0, -2));
    const packages = imported
      ? [pkg]
      : wildcards.length && !onlyMember(from, name)
        ? [from.packageName, ...wildcards]
        : [];
    for (const p of packages) {
      // oxlint-disable-next-line no-await-in-loop -- stop at the first package that has the class
      const text = await this.files.libraryClass(p ? `${p}.${name}` : name, resolution);
      if (text == null) continue;
      const file = parseSource(text);
      // Only a class found through a wildcard gives way; an explicit import behaves as before.
      if (!imported) this.libraryFiles.add(file);
      return file;
    }
    return null;
  }
}

const projectFiles: ConstantFiles = {
  filesNamed: async (name) => (await call(commands.findFilesNamed(name))).map(String),
  read: async (path) => {
    try {
      return await call(commands.fsReadText(path));
    } catch {
      return null;
    }
  },
  libraryClass: async (fqn, resolution) => {
    try {
      return await call(commands.javaLibraryConstants(fqn, resolution));
    } catch {
      return null;
    }
  },
};

let shared: ConstantPool | null = null;

/** The project's pool, shared by the route index and the editors. */
export function constantPool(): ConstantPool {
  return (shared ??= new ConstantPool(projectFiles));
}

/** Forgets the loaded classes when sources, dependencies or the project change. */
export function resetConstantPool() {
  shared = null;
}
