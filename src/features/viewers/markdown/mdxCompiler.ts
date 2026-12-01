/**
 * Lazy-loaded MDX 3 + TypeScript/JSX compiler and workspace module bundler.
 *
 * Loaded only after the user opts into running JSX in an `.mdx` preview (or when
 * `languages.markdown.mdxExecution` is `"trusted"` in a trusted project), keeping
 * `@mdx-js/mdx` and `sucrase` out of the startup bundle.
 */
import { compile } from "@mdx-js/mdx";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { transform as sucraseTransform } from "sucrase";
import { editorsFor } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { imageUrl } from "../previewImages";
import { isMediaPath, MDX_MEDIA_SENTINEL_PREFIX, readMediaBytes } from "../previewMedia";
import { ANCHOR_PREFIX, frontMatter, joinPath, slugify } from "./render";
import type { MdxBundlePayload, MdxMediaPayload, MdxPreviewError, MdxSerializedModule } from "./mdxTypes";

const CODE_EXTENSIONS = [
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".mdx",
  ".md",
  ".markdown",
  ".json",
  ".css",
] as const;

const INDEX_FILES = [
  "index.tsx",
  "index.ts",
  "index.jsx",
  "index.js",
  "index.mjs",
  "index.cjs",
  "index.mdx",
  "index.md",
] as const;

const IMAGE_EXTENSIONS = new Set([".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".bmp"]);

const DOC_ROOT_MARKERS = [
  "docs.json",
  "mint.json",
  "docusaurus.config.ts",
  "docusaurus.config.js",
  "docusaurus.config.mjs",
  "next.config.mjs",
  "next.config.js",
  "next.config.ts",
  "vite.config.ts",
  "vite.config.js",
  "astro.config.mjs",
] as const;

const GUEST_BUILTINS = new Set([
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom",
  "react-dom/client",
  "@mdx-js/react",
  "path",
  "path/posix",
  "events",
  "process",
  "util",
  "assert",
  "url",
  "console",
]);

const SERVER_NOOP_BUILTINS = new Set([
  "fs",
  "fs/promises",
  "net",
  "tls",
  "dns",
  "dgram",
  "child_process",
  "cluster",
  "module",
  "readline",
  "repl",
  "http",
  "http2",
  "https",
  "os",
  "crypto",
  "stream",
  "zlib",
  "tty",
  "vm",
  "worker_threads",
  "perf_hooks",
]);

export interface MdxFsAdapter {
  allowedRoots: readonly string[];
  existsFile(absPath: string): Promise<boolean>;
  readText(absPath: string): Promise<string>;
  readImageDataUrl(absPath: string): Promise<string>;
  readMediaBytes?(absPath: string): Promise<MdxMediaPayload>;
  listDirCss?(dirPath: string): Promise<string[]>;
  /** Resolves symlinks to a canonical POSIX path, or null when the path cannot be resolved. */
  realpath?(absPath: string): Promise<string | null>;
}

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function normalizePosix(p: string): string {
  const replaced = p.replace(/\\/g, "/");
  return joinPath("/", replaced.startsWith("/") || /^[A-Za-z]:\//.test(replaced) ? replaced : `/${replaced}`);
}

function dirnamePosix(p: string): string {
  const norm = normalizePosix(p);
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return "/";
  if (idx === 2 && norm[1] === ":") return norm.slice(0, 3);
  return norm.slice(0, idx);
}

function extnameLower(p: string): string {
  const base = p.slice(p.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function isDeclarationFile(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts");
}

function decodeLenient(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function withinAllowedRoots(candidate: string, allowedRoots: readonly string[]): boolean {
  const norm = normalizePosix(candidate);
  return allowedRoots.some((rawRoot) => {
    const r = normalizePosix(rawRoot).replace(/\/+$/, "");
    if (!r || r === "/") return norm.startsWith("/");
    return norm === r || norm.startsWith(`${r}/`);
  });
}

async function resolveRealpath(fs: MdxFsAdapter, absPath: string): Promise<string | null> {
  const norm = normalizePosix(absPath);
  if (!fs.realpath) return norm;
  const resolved = await fs.realpath(norm).catch(() => null);
  return resolved ? normalizePosix(resolved) : null;
}

async function isWithinAllowedRootsCanonical(fs: MdxFsAdapter, candidate: string): Promise<boolean> {
  const norm = normalizePosix(candidate);
  if (!withinAllowedRoots(norm, fs.allowedRoots)) return false;
  if (!fs.realpath) return true;
  const canonCandidate = await resolveRealpath(fs, norm);
  if (!canonCandidate) return false;
  const canonRoots = (await Promise.all(fs.allowedRoots.map((root) => resolveRealpath(fs, root)))).filter(
    (r): r is string => r !== null,
  );
  if (canonRoots.length === 0) return false;
  return withinAllowedRoots(canonCandidate, canonRoots);
}

async function isWithinDirCanonical(fs: MdxFsAdapter, candidate: string, dir: string): Promise<boolean> {
  const normCandidate = normalizePosix(candidate);
  const normDir = normalizePosix(dir);
  if (!withinAllowedRoots(normCandidate, [normDir])) return false;
  if (!fs.realpath) return true;
  const [canonCandidate, canonDir] = await Promise.all([
    resolveRealpath(fs, normCandidate),
    resolveRealpath(fs, normDir),
  ]);
  if (!canonCandidate || !canonDir) return false;
  return withinAllowedRoots(canonCandidate, [canonDir]);
}

export function createDefaultMdxFs(allowedRoots: readonly string[]): MdxFsAdapter {
  const probeCache = new Map<string, Promise<{ isFile: boolean }>>();
  const realpathCache = new Map<string, Promise<string | null>>();
  let canonicalRootsPromise: Promise<string[]> | null = null;

  const readMemFile = async (absPath: string): Promise<string | undefined> => {
    if (isTauri()) return undefined;
    const { docBackend } = await import("@/editor/core/backend");
    const mem = docBackend() as { files?: Map<string, string> };
    return mem.files?.get(absPath);
  };

  const realpath = (absPath: string): Promise<string | null> => {
    const norm = normalizePosix(absPath);
    if (!isTauri()) return Promise.resolve(norm);
    let pending = realpathCache.get(norm);
    if (!pending) {
      pending = call(commands.fsCanonicalize(norm)).then(
        (resolved) => normalizePosix(resolved),
        async () => {
          // Allow an open unsaved buffer whose file is not yet on disk if its parent dir resolves cleanly.
          if (editorsFor(norm)[0]) {
            const parent = dirnamePosix(norm);
            const base = norm.slice(norm.lastIndexOf("/") + 1);
            if (parent !== norm && base) {
              const canonParent = await call(commands.fsCanonicalize(parent)).then(
                (p) => normalizePosix(p),
                () => null,
              );
              if (canonParent) return joinPath(canonParent, base);
            }
          }
          return null;
        },
      );
      realpathCache.set(norm, pending);
    }
    return pending;
  };

  const getCanonicalRoots = (): Promise<string[]> => {
    canonicalRootsPromise ??= Promise.all(allowedRoots.map((r) => realpath(r))).then((resolved) =>
      resolved.filter((r): r is string => r !== null),
    );
    return canonicalRootsPromise;
  };

  const isAllowedPath = async (absPath: string): Promise<boolean> => {
    const norm = normalizePosix(absPath);
    if (!withinAllowedRoots(norm, allowedRoots)) return false;
    if (!isTauri()) return true;
    const [canon, roots] = await Promise.all([realpath(norm), getCanonicalRoots()]);
    return canon !== null && roots.length > 0 && withinAllowedRoots(canon, roots);
  };

  const statFile = (absPath: string): Promise<{ isFile: boolean }> => {
    if (!withinAllowedRoots(absPath, allowedRoots)) {
      return Promise.resolve({ isFile: false });
    }
    let pending = probeCache.get(absPath);
    if (!pending) {
      pending = (async () => {
        if (!(await isAllowedPath(absPath))) return { isFile: false };
        const open = editorsFor(absPath)[0];
        if (open) return { isFile: true };
        const memHit = await readMemFile(absPath);
        if (memHit !== undefined) return { isFile: true };
        return call(commands.fsProbe(absPath)).then(
          () => ({ isFile: true }),
          () => ({ isFile: false }),
        );
      })();
      probeCache.set(absPath, pending);
    }
    return pending;
  };

  return {
    allowedRoots,
    realpath,
    existsFile: async (absPath) => (await statFile(absPath)).isFile,
    readText: async (absPath) => {
      if (!(await isAllowedPath(absPath))) {
        throw new Error(`Import path escapes project root: ${absPath}`);
      }
      const open = editorsFor(absPath)[0];
      if (open) return open.view.state.doc.toString();
      const memHit = await readMemFile(absPath);
      if (memHit !== undefined) return memHit;
      return call(commands.fsReadText(absPath));
    },
    readImageDataUrl: async (absPath) => {
      if (!(await isAllowedPath(absPath))) {
        throw new Error(`Asset path escapes project root: ${absPath}`);
      }
      return imageUrl(absPath);
    },
    readMediaBytes: async (absPath) => {
      if (!(await isAllowedPath(absPath))) {
        throw new Error(`Media path escapes project root: ${absPath}`);
      }
      return readMediaBytes(absPath);
    },
    listDirCss: async (dirPath) => {
      const normDir = normalizePosix(dirPath).replace(/\/+$/, "");
      if (!(await isAllowedPath(normDir))) return [];
      if (!isTauri()) {
        const { docBackend } = await import("@/editor/core/backend");
        const mem = docBackend() as { files?: Map<string, string> };
        if (!mem.files) return [];
        const prefix = `${normDir}/`;
        return [...mem.files.keys()]
          .filter(
            (k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/") && k.toLowerCase().endsWith(".css"),
          )
          .sort();
      }
      const entries = await call(commands.fsReadDir(normDir)).catch(() => []);
      const candidates = entries
        .filter((e) => e.kind === "file" && e.name.toLowerCase().endsWith(".css"))
        .map((e) => normalizePosix(e.path))
        .sort();
      const checked = await Promise.all(candidates.map(async (p) => ((await isAllowedPath(p)) ? p : null)));
      return checked.filter((p): p is string => p !== null);
    },
  };
}

function hastText(node: HastNode): string {
  if (node.type === "text" && typeof node.value === "string") return node.value;
  if (!Array.isArray(node.children)) return "";
  return node.children.map(hastText).join("");
}

function rehypeHeadingSlugs() {
  return (tree: HastNode) => {
    const seen = new Map<string, number>();
    const walk = (node: HastNode) => {
      if (node.type === "element" && node.tagName && /^h[1-6]$/.test(node.tagName)) {
        node.properties ??= {};
        if (!node.properties.id) {
          const base = slugify(hastText(node));
          if (base) {
            const count = seen.get(base) ?? 0;
            seen.set(base, count + 1);
            const slug = count === 0 ? base : `${base}-${count}`;
            node.properties.id = `${ANCHOR_PREFIX}${slug}`;
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    };
    walk(tree);
  };
}

export function parseFrontmatterObject(source: string): Record<string, unknown> {
  const fm = frontMatter(source);
  if (!fm) return {};
  const out: Record<string, unknown> = {};
  for (const [k, rawVal] of fm.fields) {
    const trimmed = rawVal.trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      out[k] = trimmed.slice(1, -1);
    } else if (trimmed === "true") {
      out[k] = true;
    } else if (trimmed === "false") {
      out[k] = false;
    } else if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      out[k] = Number(trimmed);
    } else {
      out[k] = trimmed;
    }
  }
  return out;
}

function declaresIdentifier(source: string, ident: string): boolean {
  const re = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var|function|class)\\s+${ident}\\b`);
  return re.test(source);
}

export function buildCodeFrame(source: string, line?: number, column?: number): string | undefined {
  if (!line || line < 1) return undefined;
  const lines = source.split(/\r?\n/);
  if (line > lines.length) return undefined;
  const start = Math.max(1, line - 2);
  const end = Math.min(lines.length, line + 2);
  const pad = String(end).length;
  const out: string[] = [];
  for (let l = start; l <= end; l++) {
    const marker = l === line ? ">" : " ";
    out.push(`${marker} ${String(l).padStart(pad, " ")} | ${lines[l - 1] ?? ""}`);
    if (l === line && column && column >= 1) {
      out.push(`  ${" ".repeat(pad)} | ${" ".repeat(Math.max(0, column - 1))}^`);
    }
  }
  return out.join("\n");
}

function toMdxError(
  err: unknown,
  source: string,
  filePath: string,
  kind: MdxPreviewError["kind"] = "compile",
): MdxPreviewError {
  if (err && typeof err === "object" && "kind" in err && "message" in err) {
    return err as MdxPreviewError;
  }
  const anyErr = err as {
    message?: string;
    reason?: string;
    line?: number;
    column?: number;
    loc?: { line?: number; column?: number };
    place?: { line?: number; column?: number; start?: { line?: number; column?: number } };
    stack?: string;
  };
  const line = anyErr?.line ?? anyErr?.loc?.line ?? anyErr?.place?.line ?? anyErr?.place?.start?.line;
  const rawCol = anyErr?.column ?? anyErr?.loc?.column ?? anyErr?.place?.column ?? anyErr?.place?.start?.column;
  const column = typeof rawCol === "number" ? Math.max(1, rawCol) : undefined;
  return {
    kind,
    message: String(anyErr?.reason || anyErr?.message || err),
    filePath,
    line,
    column,
    codeFrame: buildCodeFrame(source, line, column),
    stack: typeof anyErr?.stack === "string" ? anyErr.stack : undefined,
  };
}

/** Extracts static `require("...")` arguments while ignoring JS comments and string literals. */
export function extractCjsRequires(code: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const len = code.length;
  let i = 0;
  const isIdent = (c: string) => /[A-Za-z0-9_$]/.test(c);

  const skipQuoted = (quote: string) => {
    i++;
    while (i < len) {
      if (code[i] === "\\") {
        i += 2;
        continue;
      }
      if (code[i] === quote) {
        i++;
        return;
      }
      i++;
    }
  };

  while (i < len) {
    const ch = code[i]!;
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      skipQuoted(ch);
      continue;
    }
    if (
      ch === "r" &&
      code.startsWith("require", i) &&
      (i === 0 || (!isIdent(code[i - 1]!) && code[i - 1] !== ".")) &&
      (i + 7 >= len || !isIdent(code[i + 7]!))
    ) {
      let j = i + 7;
      while (j < len && /\s/.test(code[j]!)) j++;
      if (code[j] === "(") {
        j++;
        while (j < len && /\s/.test(code[j]!)) j++;
        const quote = code[j];
        if (quote === '"' || quote === "'") {
          j++;
          let spec = "";
          let closed = false;
          while (j < len) {
            const c = code[j]!;
            if (c === "\\") {
              if (j + 1 < len) spec += code[j + 1]!;
              j += 2;
              continue;
            }
            if (c === quote) {
              j++;
              while (j < len && /\s/.test(code[j]!)) j++;
              if (code[j] === ")") closed = true;
              break;
            }
            spec += c;
            j++;
          }
          if (closed && spec && !seen.has(spec)) {
            seen.add(spec);
            found.push(spec);
          }
          i = j + 1;
          continue;
        }
      }
    }
    i++;
  }
  return found;
}

export async function compileMdxUnit(
  source: string,
  filePath: string,
): Promise<{ cjsCode: string; requires: string[]; frontmatter: Record<string, unknown> }> {
  const fm = parseFrontmatterObject(source);
  const needsFmExport = Object.keys(fm).length > 0 && !declaresIdentifier(source, "frontmatter");
  const isPlainMd = /\.(?:md|markdown)$/i.test(filePath);

  let esmCode: string;
  try {
    const vfile = await compile(
      { value: source, path: filePath },
      {
        format: "mdx",
        outputFormat: "program",
        development: false,
        providerImportSource: "@mdx-js/react",
        remarkPlugins: [[remarkFrontmatter, ["yaml", "toml"]], remarkGfm],
        rehypePlugins: [rehypeHeadingSlugs],
      },
    );
    esmCode = String(vfile);
  } catch (err) {
    if (isPlainMd) {
      try {
        const vfile = await compile(
          { value: source, path: filePath },
          {
            format: "md",
            outputFormat: "program",
            development: false,
            providerImportSource: "@mdx-js/react",
            remarkPlugins: [[remarkFrontmatter, ["yaml", "toml"]], remarkGfm],
            rehypePlugins: [rehypeHeadingSlugs],
          },
        );
        esmCode = String(vfile);
      } catch {
        throw toMdxError(err, source, filePath, "compile");
      }
    } else {
      throw toMdxError(err, source, filePath, "compile");
    }
  }

  if (needsFmExport) {
    esmCode = `export const frontmatter = ${JSON.stringify(fm)};\n${esmCode}`;
  }

  try {
    const cjs = sucraseTransform(esmCode, {
      transforms: ["imports"],
      production: true,
      filePath,
    }).code;
    return { cjsCode: cjs, requires: extractCjsRequires(cjs), frontmatter: fm };
  } catch (err) {
    throw toMdxError(err, source, filePath, "compile");
  }
}

export function transpileCodeUnit(source: string, filePath: string): { cjsCode: string; requires: string[] } {
  try {
    const isTs = /\.(?:tsx?|mts|cts)$/i.test(filePath);
    const cjs = sucraseTransform(source, {
      transforms: isTs ? ["typescript", "jsx", "imports"] : ["jsx", "imports"],
      jsxRuntime: "automatic",
      production: true,
      filePath,
    }).code;
    return { cjsCode: cjs, requires: extractCjsRequires(cjs) };
  } catch (err) {
    throw toMdxError(err, source, filePath, "compile");
  }
}

/** Strips `//` comments, `/* *\/` comments, and trailing commas from JSONC (`tsconfig.json`). */
export function stripJsonc(src: string): string {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < src.length) {
    const ch = src[i]!;
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
    } else if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
    } else if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i + 1 < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }

  let clean = "";
  let j = 0;
  let inQuoted = false;
  while (j < out.length) {
    const c = out[j]!;
    if (inQuoted) {
      clean += c;
      if (c === "\\" && j + 1 < out.length) {
        clean += out[j + 1]!;
        j += 2;
        continue;
      }
      if (c === '"') inQuoted = false;
      j++;
      continue;
    }
    if (c === '"') {
      inQuoted = true;
      clean += c;
      j++;
    } else if (c === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k++;
      if (k < out.length && (out[k] === "}" || out[k] === "]")) {
        j++;
        continue;
      }
      clean += c;
      j++;
    } else {
      clean += c;
      j++;
    }
  }
  return clean;
}

function ancestorDirs(startDir: string, allowedRoots: readonly string[]): string[] {
  const dirs: string[] = [];
  let cur = normalizePosix(startDir);
  while (withinAllowedRoots(cur, allowedRoots)) {
    dirs.push(cur);
    const parent = dirnamePosix(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

async function probeCandidate(fs: MdxFsAdapter, baseCandidate: string, containingDir?: string): Promise<string | null> {
  const norm = normalizePosix(baseCandidate);
  if (!withinAllowedRoots(norm, fs.allowedRoots)) return null;
  if (containingDir && !withinAllowedRoots(norm, [containingDir])) return null;

  const accept = async (candidate: string): Promise<string | null> => {
    if (isDeclarationFile(candidate)) return null;
    if (!(await fs.existsFile(candidate))) return null;
    if (!(await isWithinAllowedRootsCanonical(fs, candidate))) return null;
    if (containingDir && !(await isWithinDirCanonical(fs, candidate, containingDir))) return null;
    return candidate;
  };

  const direct = await accept(norm);
  if (direct) return direct;

  const tsRemaps: Array<[string, readonly string[]]> = [
    [".js", [".tsx", ".ts", ".jsx"]],
    [".jsx", [".tsx", ".ts"]],
    [".mjs", [".mts", ".ts"]],
    [".cjs", [".cts", ".ts"]],
  ];
  for (const [jsExt, tsExts] of tsRemaps) {
    if (norm.endsWith(jsExt)) {
      const stem = norm.slice(0, -jsExt.length);
      for (const ext of tsExts) {
        // oxlint-disable-next-line no-await-in-loop -- sequential priority order mirrors TypeScript resolution
        const hit = await accept(`${stem}${ext}`);
        if (hit) return hit;
      }
    }
  }

  for (const ext of CODE_EXTENSIONS) {
    // oxlint-disable-next-line no-await-in-loop -- deterministic extension precedence
    const hit = await accept(`${norm}${ext}`);
    if (hit) return hit;
  }

  for (const idx of INDEX_FILES) {
    // oxlint-disable-next-line no-await-in-loop -- deterministic index file precedence
    const hit = await accept(joinPath(norm, idx));
    if (hit) return hit;
  }

  return null;
}

async function loadTsconfigOptions(
  fs: MdxFsAdapter,
  cfgPath: string,
  depth = 0,
): Promise<{ baseDir: string; compilerOptions: Record<string, unknown> } | null> {
  if (depth > 5 || !(await fs.existsFile(cfgPath)) || !(await isWithinAllowedRootsCanonical(fs, cfgPath))) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripJsonc(await fs.readText(cfgPath))) as Record<string, unknown>;
  } catch {
    return null;
  }
  const cfgDir = dirnamePosix(cfgPath);
  let effectiveBaseDir = cfgDir;
  let merged: Record<string, unknown> = {};

  if (typeof parsed.extends === "string" && (parsed.extends.startsWith(".") || parsed.extends.startsWith("/"))) {
    const extBase = joinPath(cfgDir, parsed.extends);
    const parentPath = (await fs.existsFile(extBase))
      ? extBase
      : (await fs.existsFile(`${extBase}.json`))
        ? `${extBase}.json`
        : null;
    if (parentPath) {
      const parent = await loadTsconfigOptions(fs, parentPath, depth + 1);
      if (parent) {
        effectiveBaseDir = parent.baseDir;
        merged = { ...parent.compilerOptions };
      }
    }
  }

  if (parsed.compilerOptions && typeof parsed.compilerOptions === "object") {
    const co = parsed.compilerOptions as Record<string, unknown>;
    if ("baseUrl" in co || "paths" in co) effectiveBaseDir = cfgDir;
    merged = { ...merged, ...co };
  }

  return { baseDir: effectiveBaseDir, compilerOptions: merged };
}

async function resolveViaTsconfig(fs: MdxFsAdapter, spec: string, importerDir: string): Promise<string | null> {
  for (const dir of ancestorDirs(importerDir, fs.allowedRoots)) {
    for (const cfgName of ["tsconfig.json", "jsconfig.json"]) {
      // oxlint-disable-next-line no-await-in-loop -- walks nearest tsconfig first
      const loaded = await loadTsconfigOptions(fs, joinPath(dir, cfgName));
      if (!loaded) continue;
      const { compilerOptions } = loaded;
      const baseDir =
        typeof compilerOptions.baseUrl === "string"
          ? joinPath(loaded.baseDir, compilerOptions.baseUrl)
          : loaded.baseDir;

      if (compilerOptions.paths && typeof compilerOptions.paths === "object") {
        const pathsMap = compilerOptions.paths as Record<string, unknown>;
        for (const [pattern, targets] of Object.entries(pathsMap)) {
          if (!Array.isArray(targets)) continue;
          const starIdx = pattern.indexOf("*");
          let starMatch: string | null = null;
          if (starIdx >= 0) {
            const prefix = pattern.slice(0, starIdx);
            const suffix = pattern.slice(starIdx + 1);
            if (spec.startsWith(prefix) && spec.endsWith(suffix) && spec.length >= prefix.length + suffix.length) {
              starMatch = spec.slice(prefix.length, spec.length - suffix.length);
            }
          } else if (pattern === spec) {
            starMatch = "";
          }
          if (starMatch !== null) {
            for (const target of targets) {
              if (typeof target !== "string") continue;
              const candidate = joinPath(baseDir, target.replace("*", starMatch));
              // oxlint-disable-next-line no-await-in-loop -- tries mapped targets in order
              const found = await probeCandidate(fs, candidate);
              if (found) return found;
            }
          }
        }
      }

      if (typeof compilerOptions.baseUrl === "string") {
        const candidate = joinPath(baseDir, spec);
        if (!candidate.split("/").includes("node_modules")) {
          // oxlint-disable-next-line no-await-in-loop -- fallback to baseUrl
          const found = await probeCandidate(fs, candidate);
          if (found) return found;
        }
      }
    }
  }
  return null;
}

function splitBarePackage(spec: string): { pkgName: string; subpath: string } {
  if (spec.startsWith("@")) {
    const first = spec.indexOf("/");
    if (first > 0) {
      const second = spec.indexOf("/", first + 1);
      if (second > 0) {
        return { pkgName: spec.slice(0, second), subpath: spec.slice(second + 1) };
      }
    }
    return { pkgName: spec, subpath: "" };
  }
  const slash = spec.indexOf("/");
  return slash > 0 ? { pkgName: spec.slice(0, slash), subpath: spec.slice(slash + 1) } : { pkgName: spec, subpath: "" };
}

function matchPackageExportsTarget(val: unknown, star: string | null): string | null {
  if (typeof val === "string") {
    return star !== null ? val.replace("*", star) : val;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      const hit = matchPackageExportsTarget(item, star);
      if (hit) return hit;
    }
    return null;
  }
  if (val && typeof val === "object") {
    const rec = val as Record<string, unknown>;
    for (const cond of ["browser", "import", "module", "default", "require"]) {
      if (cond in rec) {
        const hit = matchPackageExportsTarget(rec[cond], star);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function resolveExportsField(exportsVal: unknown, subpath: string): string | null {
  const key = subpath ? `./${subpath}` : ".";
  if ((typeof exportsVal === "string" || Array.isArray(exportsVal)) && !subpath) {
    return matchPackageExportsTarget(exportsVal, null);
  }
  if (exportsVal && typeof exportsVal === "object" && !Array.isArray(exportsVal)) {
    const map = exportsVal as Record<string, unknown>;
    const hasSubpathKeys = Object.keys(map).some((k) => k.startsWith("."));
    if (!hasSubpathKeys) {
      return subpath ? null : matchPackageExportsTarget(exportsVal, null);
    }
    if (key in map) {
      return matchPackageExportsTarget(map[key], null);
    }
    for (const [pattern, targetVal] of Object.entries(map)) {
      const starIdx = pattern.indexOf("*");
      if (starIdx < 0) continue;
      const prefix = pattern.slice(0, starIdx);
      const suffix = pattern.slice(starIdx + 1);
      if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
        const hit = matchPackageExportsTarget(targetVal, key.slice(prefix.length, key.length - suffix.length));
        if (hit) return hit;
      }
    }
  }
  return null;
}

async function resolveNodeModules(
  fs: MdxFsAdapter,
  spec: string,
  importerDir: string,
): Promise<{ path: string; disabled?: boolean } | null> {
  const { pkgName, subpath } = splitBarePackage(spec);
  for (const dir of ancestorDirs(importerDir, fs.allowedRoots)) {
    const pkgDir = joinPath(dir, `node_modules/${pkgName}`);
    const pkgJsonPath = joinPath(pkgDir, "package.json");
    // oxlint-disable-next-line no-await-in-loop -- walks nearest node_modules upward
    const hasPkgJson = (await fs.existsFile(pkgJsonPath)) && (await isWithinAllowedRootsCanonical(fs, pkgJsonPath));
    let pkgJson: Record<string, unknown> | null = null;
    if (hasPkgJson) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- reads found package.json
        pkgJson = JSON.parse(await fs.readText(pkgJsonPath)) as Record<string, unknown>;
      } catch {
        pkgJson = null;
      }
    }

    const applyBrowserRemap = async (resolved: string): Promise<{ path: string; disabled?: boolean } | null> => {
      if (pkgJson?.browser && typeof pkgJson.browser === "object") {
        const browserMap = pkgJson.browser as Record<string, unknown>;
        const match = Object.entries(browserMap).find(([fromRel]) => {
          const fromAbs = joinPath(pkgDir, fromRel);
          return fromAbs === resolved || `${fromAbs}.js` === resolved;
        });
        if (match) {
          const [, toVal] = match;
          if (toVal === false) return { path: resolved, disabled: true };
          if (typeof toVal === "string") {
            const mapped = await probeCandidate(fs, joinPath(pkgDir, toVal), pkgDir);
            return mapped ? { path: mapped } : null;
          }
        }
      }
      return { path: resolved };
    };

    if (pkgJson && "exports" in pkgJson) {
      const expTarget = resolveExportsField(pkgJson.exports, subpath);
      if (expTarget) {
        const trimmedTarget = expTarget.trim();
        const candidate = joinPath(pkgDir, trimmedTarget);
        if (!(trimmedTarget === "." || trimmedTarget.startsWith("./")) || !withinAllowedRoots(candidate, [pkgDir])) {
          return null;
        }
        // oxlint-disable-next-line no-await-in-loop -- resolves matched exports target within package dir
        const found = await probeCandidate(fs, candidate, pkgDir);
        if (!found) return null;
        // oxlint-disable-next-line no-await-in-loop -- applies browser field remapping
        return applyBrowserRemap(found);
      }
    }

    if (!subpath) {
      if (pkgJson) {
        const entries = [pkgJson.browser, pkgJson.module, pkgJson["jsnext:main"], pkgJson.main];
        for (const entry of entries) {
          if (typeof entry !== "string") continue;
          // oxlint-disable-next-line no-await-in-loop -- tries package entry fields in priority order
          const found = await probeCandidate(fs, joinPath(pkgDir, entry), pkgDir);
          if (found) {
            // oxlint-disable-next-line no-await-in-loop -- applies browser field remapping
            const remapped = await applyBrowserRemap(found);
            if (remapped) return remapped;
          }
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- probes package index fallback
      const idxFound = await probeCandidate(fs, pkgDir, pkgDir);
      if (idxFound) {
        // oxlint-disable-next-line no-await-in-loop -- applies browser field remapping
        const remapped = await applyBrowserRemap(idxFound);
        if (remapped) return remapped;
      }
    } else {
      // oxlint-disable-next-line no-await-in-loop -- probes package subpath
      const subFound = await probeCandidate(fs, joinPath(pkgDir, subpath), pkgDir);
      if (subFound) {
        // oxlint-disable-next-line no-await-in-loop -- applies browser field remapping
        const remapped = await applyBrowserRemap(subFound);
        if (remapped) return remapped;
      }
    }
  }
  return null;
}

async function resolveRootRelativeCandidates(
  fs: MdxFsAdapter,
  spec: string,
  importerDir: string,
  entryDir: string,
): Promise<string[]> {
  const rel = spec.replace(/^\/+/, "");
  const bases: string[] = [];
  for (const start of [importerDir, entryDir]) {
    for (const dir of ancestorDirs(start, fs.allowedRoots)) {
      let hasMarker = false;
      for (const marker of DOC_ROOT_MARKERS) {
        // oxlint-disable-next-line no-await-in-loop -- checks lightweight docs root marker
        if (await fs.existsFile(joinPath(dir, marker))) {
          hasMarker = true;
          break;
        }
      }
      if (hasMarker && !bases.includes(dir)) bases.push(dir);
    }
  }
  for (const root of fs.allowedRoots) {
    const norm = normalizePosix(root);
    if (!bases.includes(norm)) bases.push(norm);
  }
  return bases.map((b) => joinPath(b, rel));
}

function stripResourceQuery(spec: string): string {
  const q = spec.search(/[?#]/);
  return q >= 0 ? spec.slice(0, q) : spec;
}

export async function resolveAndBundleMdx(options: {
  sourceText: string;
  entryPath: string;
  fs: MdxFsAdapter;
}): Promise<MdxBundlePayload> {
  const { sourceText, entryPath, fs } = options;
  const normEntry = normalizePosix(entryPath || "/untitled.mdx");
  const entryDir = dirnamePosix(normEntry);
  const modules: Record<string, MdxSerializedModule> = {};
  const inFlight = new Map<string, Promise<void>>();

  const resolveSpec = async (rawSpec: string, importerPath: string): Promise<{ id: string; noop?: boolean }> => {
    const clean = stripResourceQuery(rawSpec.trim());
    const strippedNode = clean.startsWith("node:") ? clean.slice(5) : clean;

    if (GUEST_BUILTINS.has(strippedNode)) {
      return { id: `builtin:${strippedNode}` };
    }
    if (clean.startsWith("node:") && SERVER_NOOP_BUILTINS.has(strippedNode)) {
      return { id: `noop:${strippedNode}`, noop: true };
    }

    const importerDir = dirnamePosix(importerPath);
    const isRelative = clean === "." || clean === ".." || clean.startsWith("./") || clean.startsWith("../");

    if (isRelative) {
      const candidate = joinPath(importerDir, clean);
      if (!withinAllowedRoots(candidate, fs.allowedRoots)) {
        throw {
          kind: "module",
          message: tx`Import "${rawSpec}" resolves outside the project root`,
          filePath: importerPath,
        } satisfies MdxPreviewError;
      }
      const found = await probeCandidate(fs, candidate);
      if (found) return { id: found };
      throw {
        kind: "module",
        message: tx`Cannot find module "${rawSpec}" from ${importerPath}`,
        filePath: importerPath,
      } satisfies MdxPreviewError;
    }

    if (clean.startsWith("/")) {
      if (withinAllowedRoots(clean, fs.allowedRoots)) {
        const direct = await probeCandidate(fs, clean);
        if (direct) return { id: direct };
      }
      const candidates = await resolveRootRelativeCandidates(fs, clean, importerDir, entryDir);
      for (const cand of candidates) {
        // oxlint-disable-next-line no-await-in-loop -- tries docs root then workspace root
        const found = await probeCandidate(fs, cand);
        if (found) return { id: found };
      }
      throw {
        kind: "module",
        message: tx`Cannot find root-relative module "${rawSpec}"`,
        filePath: importerPath,
      } satisfies MdxPreviewError;
    }

    const inNodeModules = importerPath.split("/").includes("node_modules");
    if (!inNodeModules) {
      const tsFound = await resolveViaTsconfig(fs, clean, importerDir);
      if (tsFound) return { id: tsFound };
    }

    const nmFound = await resolveNodeModules(fs, clean, importerDir);
    if (nmFound) {
      return nmFound.disabled ? { id: `noop:${nmFound.path}`, noop: true } : { id: nmFound.path };
    }

    if (SERVER_NOOP_BUILTINS.has(strippedNode)) {
      return { id: `noop:${strippedNode}`, noop: true };
    }

    throw {
      kind: "module",
      message: tx`Cannot resolve module "${rawSpec}" from ${importerPath}`,
      filePath: importerPath,
    } satisfies MdxPreviewError;
  };

  const loadModuleById = (id: string, noop = false): Promise<void> => {
    if (id.startsWith("builtin:") || id in modules) return Promise.resolve();
    if (noop || id.startsWith("noop:")) {
      modules[id] = { id, kind: "noop", deps: {} };
      return Promise.resolve();
    }
    const existing = inFlight.get(id);
    if (existing) return existing;

    const task = (async () => {
      const ext = extnameLower(id);
      if (IMAGE_EXTENSIONS.has(ext)) {
        const dataUrl = await fs.readImageDataUrl(id);
        modules[id] = { id, kind: "asset", dataUrl, deps: {} };
        return;
      }
      if (isMediaPath(id)) {
        modules[id] = { id, kind: "asset", dataUrl: `${MDX_MEDIA_SENTINEL_PREFIX}${id}`, deps: {} };
        return;
      }

      const rawText = await fs.readText(id);
      if (ext === ".css") {
        modules[id] = { id, kind: "css", cssText: rawText, deps: {} };
        return;
      }
      if (ext === ".json") {
        let jsonValue: unknown;
        try {
          jsonValue = JSON.parse(rawText);
        } catch (err) {
          throw toMdxError(err, rawText, id, "compile");
        }
        modules[id] = { id, kind: "json", jsonValue, deps: {} };
        return;
      }

      const unit =
        ext === ".mdx" || ext === ".md" || ext === ".markdown"
          ? await compileMdxUnit(rawText, id)
          : transpileCodeUnit(rawText, id);

      const modRecord: MdxSerializedModule = {
        id,
        kind: "factory",
        cjsCode: unit.cjsCode,
        deps: {},
      };
      modules[id] = modRecord;

      await Promise.all(
        unit.requires.map(async (spec) => {
          const resolved = await resolveSpec(spec, id);
          modRecord.deps[spec] = resolved.id;
          await loadModuleById(resolved.id, resolved.noop);
        }),
      );
    })();

    inFlight.set(id, task);
    return task;
  };

  const compiledEntry = await compileMdxUnit(sourceText, normEntry);
  const entryRecord: MdxSerializedModule = {
    id: normEntry,
    kind: "factory",
    cjsCode: compiledEntry.cjsCode,
    deps: {},
  };
  modules[normEntry] = entryRecord;

  await Promise.all(
    compiledEntry.requires.map(async (spec) => {
      const resolved = await resolveSpec(spec, normEntry);
      entryRecord.deps[spec] = resolved.id;
      await loadModuleById(resolved.id, resolved.noop);
    }),
  );

  // Discover docs-root global stylesheets (e.g. Mintlify `docs/home.css` alongside `docs.json` / `mint.json`).
  const globalStyles: Array<{ id: string; cssText: string }> = [];
  const ancestorChecks = await Promise.all(
    ancestorDirs(entryDir, fs.allowedRoots).map(async (dir) => {
      const [hasDocs, hasMint] = await Promise.all([
        fs.existsFile(joinPath(dir, "docs.json")),
        fs.existsFile(joinPath(dir, "mint.json")),
      ]);
      return hasDocs || hasMint ? dir : null;
    }),
  );
  const docsRootDir = ancestorChecks.find((d): d is string => d !== null);
  if (docsRootDir) {
    let cssFiles: string[];
    if (fs.listDirCss) {
      cssFiles = await fs.listDirCss(docsRootDir);
    } else {
      const probes = ["home.css", "style.css", "styles.css", "custom.css"].map((name) => joinPath(docsRootDir, name));
      const checks = await Promise.all(probes.map(async (p) => ((await fs.existsFile(p)) ? p : null)));
      cssFiles = checks.filter((p): p is string => p !== null);
    }
    const loadedCss = await Promise.all(
      cssFiles.map(async (cssPath) => ({
        id: cssPath,
        cssText: (await isWithinAllowedRootsCanonical(fs, cssPath)) ? await fs.readText(cssPath).catch(() => "") : "",
      })),
    );
    for (const item of loadedCss) {
      if (item.cssText) globalStyles.push(item);
    }
  }

  const dependencyCount = Object.keys(modules).filter(
    (k) => k !== normEntry && !k.startsWith("builtin:") && !k.startsWith("noop:"),
  ).length;

  return {
    entryId: normEntry,
    modules,
    globalStyles,
    frontmatter: compiledEntry.frontmatter,
    dependencyCount,
  };
}

export async function resolveMdxImageDataUrl(fs: MdxFsAdapter, entryPath: string, src: string): Promise<string | null> {
  const clean = stripResourceQuery(src.trim());
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith("//")) return null;
  const decoded = decodeLenient(clean);
  const normEntry = normalizePosix(entryPath);
  const entryDir = dirnamePosix(normEntry);
  const candidates = decoded.startsWith("/")
    ? await resolveRootRelativeCandidates(fs, decoded, entryDir, entryDir)
    : [joinPath(entryDir, decoded)];
  for (const cand of candidates) {
    // oxlint-disable-next-line no-await-in-loop -- checks canonical root containment before reading
    if (!(await isWithinAllowedRootsCanonical(fs, cand))) continue;
    // oxlint-disable-next-line no-await-in-loop -- tries docs root before workspace root
    if (await fs.existsFile(cand)) {
      // oxlint-disable-next-line no-await-in-loop -- reads matched image
      return fs.readImageDataUrl(cand).catch(() => null);
    }
  }
  return null;
}

export async function resolveMdxMediaBytes(
  fs: MdxFsAdapter,
  entryPath: string,
  src: string,
): Promise<MdxMediaPayload | null> {
  const trimmed = src.trim();
  if (!trimmed) return null;
  const load = fs.readMediaBytes ?? readMediaBytes;

  if (trimmed.startsWith(MDX_MEDIA_SENTINEL_PREFIX)) {
    const abs = normalizePosix(trimmed.slice(MDX_MEDIA_SENTINEL_PREFIX.length));
    if (!isMediaPath(abs) || !(await isWithinAllowedRootsCanonical(fs, abs)) || !(await fs.existsFile(abs))) {
      return null;
    }
    return load(abs).catch(() => null);
  }

  const clean = stripResourceQuery(trimmed);
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith("//")) return null;
  const decoded = decodeLenient(clean);
  const normEntry = normalizePosix(entryPath);
  const entryDir = dirnamePosix(normEntry);
  const candidates = decoded.startsWith("/")
    ? await resolveRootRelativeCandidates(fs, decoded, entryDir, entryDir)
    : [joinPath(entryDir, decoded)];

  for (const cand of candidates) {
    if (!isMediaPath(cand)) continue;
    // oxlint-disable-next-line no-await-in-loop -- checks canonical root containment before reading
    if (!(await isWithinAllowedRootsCanonical(fs, cand))) continue;
    // oxlint-disable-next-line no-await-in-loop -- tries docs root before workspace root
    if (await fs.existsFile(cand)) {
      // oxlint-disable-next-line no-await-in-loop -- loads matched media file
      return load(cand).catch(() => null);
    }
  }
  return null;
}

export async function resolveMdxWorkspaceLink(
  fs: MdxFsAdapter,
  entryPath: string,
  href: string,
): Promise<{ path: string; line?: number } | null> {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
    return null;
  }
  const [rawPath, frag] = trimmed.split("#", 2);
  if (!rawPath) return null;
  const decodedPath = decodeLenient(rawPath);
  const lineMatch = frag ? /^L?(\d+)/i.exec(frag) : null;
  const line = lineMatch ? Math.max(0, Number.parseInt(lineMatch[1]!, 10) - 1) : undefined;

  const normEntry = normalizePosix(entryPath);
  const entryDir = dirnamePosix(normEntry);
  const bases = decodedPath.startsWith("/")
    ? await resolveRootRelativeCandidates(fs, decodedPath, entryDir, entryDir)
    : [joinPath(entryDir, decodedPath)];

  for (const base of bases) {
    for (const suffix of ["", ".mdx", ".md", "/index.mdx", "/index.md"]) {
      const cand = `${base.replace(/\/+$/, "")}${suffix}`;
      // oxlint-disable-next-line no-await-in-loop -- checks canonical root containment
      if (!(await isWithinAllowedRootsCanonical(fs, cand))) continue;
      // oxlint-disable-next-line no-await-in-loop -- deterministic doc link extension order
      if (await fs.existsFile(cand)) {
        return { path: cand, ...(line !== undefined ? { line } : {}) };
      }
    }
  }
  return null;
}
