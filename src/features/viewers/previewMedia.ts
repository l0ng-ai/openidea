import { editorsFor } from "@/editor/api";
import { call, commands, isTauri, type ProjectInfo } from "@/platform/ipc";
import { opensOtherShare } from "@/platform/paths";
import { dirname } from "@/platform/project";

/** Maximum media file size loaded into a preview `Blob` (128 MiB). */
export const MAX_MEDIA_SIZE = 128 * 1024 * 1024;
/** `fs_read_range` per-call cap (`ide_vfs::MAX_RANGE_LEN`). */
const RANGE_CHUNK_SIZE = 1024 * 1024;
/** Concurrent chunk reads per media file. */
const RANGE_CONCURRENCY = 4;

const MAX_CACHED_MEDIA_FILES = 6;
const MAX_CACHED_MEDIA_BYTES = 64 * 1024 * 1024;

export const MDX_MEDIA_SENTINEL_PREFIX = "mdx-media://";

export function previewRoots(project: ProjectInfo | null, path: string): string[] {
  if (!project) return [dirname(path)];
  return [...new Set([project.root, ...(project.workspace?.projects ?? [])])];
}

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

const MEDIA_MIMES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".opus": "audio/opus",
};

export interface LoadedMedia {
  bytes: Uint8Array;
  mime: string;
}

const mediaBytesCache = new Map<string, { promise: Promise<LoadedMedia>; approxBytes: number }>();
let cachedTotalBytes = 0;

const mediaBlobCache = new Map<string, Promise<string>>();
const activeBlobUrls = new Set<string>();

export function mediaMime(path: string): string | null {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return MEDIA_MIMES[base.slice(dot).toLowerCase()] ?? null;
}

export function isMediaPath(path: string): boolean {
  return mediaMime(path) !== null;
}

function decodeBase64Into(b64: string, target: Uint8Array, offset: number): number {
  const bin = atob(b64);
  const end = Math.min(bin.length, target.length - offset);
  for (let i = 0; i < end; i++) {
    target[offset + i] = bin.charCodeAt(i);
  }
  return end;
}

function decodeDataUrlMedia(raw: string, fallbackMime: string): LoadedMedia | null {
  const comma = raw.indexOf(",");
  if (!raw.startsWith("data:") || comma < 0) return null;
  const header = raw.slice(5, comma);
  const b64Index = header.indexOf(";base64");
  const mime = (b64Index >= 0 ? header.slice(0, b64Index) : header) || fallbackMime;
  const body = raw.slice(comma + 1);
  if (b64Index >= 0) {
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, mime };
  }
  const bytes = new TextEncoder().encode(decodeURIComponent(body));
  return { bytes, mime };
}

/** Reads the file again, bypassing the cache (the media viewer owns its `Blob`). */
export async function loadMediaUncached(absPath: string): Promise<LoadedMedia> {
  const mime = mediaMime(absPath);
  if (!mime) throw new Error(`Unsupported media file: ${absPath}`);

  if (!isTauri()) {
    const { docBackend } = await import("@/editor/core/backend");
    const mem = docBackend() as { files?: Map<string, string> };
    const memEntry = mem.files?.get(absPath);
    if (memEntry !== undefined) {
      const parsed = decodeDataUrlMedia(memEntry, mime);
      if (parsed) return parsed;
      const bin = atob(memEntry);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { bytes, mime };
    }
  }

  const probe = await call(commands.fsProbe(absPath));
  if (probe.size > MAX_MEDIA_SIZE) {
    throw new Error(`Media file is too large to preview (${Math.round(probe.size / (1024 * 1024))} MiB)`);
  }
  const total = probe.size;
  const bytes = new Uint8Array(total);
  if (total === 0) return { bytes, mime };

  const offsets: number[] = [];
  for (let off = 0; off < total; off += RANGE_CHUNK_SIZE) {
    offsets.push(off);
  }

  let cursor = 0;
  const workers = Array.from({ length: Math.min(RANGE_CONCURRENCY, offsets.length) }, async () => {
    while (cursor < offsets.length) {
      const off = offsets[cursor++]!;
      const len = Math.min(RANGE_CHUNK_SIZE, total - off);
      // oxlint-disable-next-line no-await-in-loop -- bounded worker pool reading range slices
      const chunk = await call(commands.fsReadRange(absPath, off, len));
      decodeBase64Into(chunk.data, bytes, chunk.offset);
    }
  });
  await Promise.all(workers);

  return { bytes, mime };
}

export function readMediaBytes(absPath: string): Promise<LoadedMedia> {
  const hit = mediaBytesCache.get(absPath);
  if (hit) return hit.promise;

  const entry = {
    approxBytes: 0,
    promise: loadMediaUncached(absPath).then((loaded) => {
      entry.approxBytes = loaded.bytes.byteLength;
      cachedTotalBytes += loaded.bytes.byteLength;
      while (
        mediaBytesCache.size > 1 &&
        (mediaBytesCache.size > MAX_CACHED_MEDIA_FILES || cachedTotalBytes > MAX_CACHED_MEDIA_BYTES)
      ) {
        const oldestKey = mediaBytesCache.keys().next().value!;
        if (oldestKey === absPath) break;
        const removed = mediaBytesCache.get(oldestKey);
        mediaBytesCache.delete(oldestKey);
        if (removed) cachedTotalBytes = Math.max(0, cachedTotalBytes - removed.approxBytes);
      }
      return loaded;
    }),
  };
  entry.promise.catch(() => {
    if (mediaBytesCache.get(absPath) === entry) {
      mediaBytesCache.delete(absPath);
    }
  });
  mediaBytesCache.set(absPath, entry);
  return entry.promise;
}

export function mediaBlobUrl(absPath: string): Promise<string> {
  let pending = mediaBlobCache.get(absPath);
  if (!pending) {
    pending = readMediaBytes(absPath).then(({ bytes, mime }) => {
      const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
      activeBlobUrls.add(url);
      return url;
    });
    pending.catch(() => {
      if (mediaBlobCache.get(absPath) === pending) mediaBlobCache.delete(absPath);
    });
    if (mediaBlobCache.size >= MAX_CACHED_MEDIA_FILES) {
      const oldest = mediaBlobCache.keys().next().value!;
      const evicted = mediaBlobCache.get(oldest);
      mediaBlobCache.delete(oldest);
      void evicted?.then((url) => {
        activeBlobUrls.delete(url);
        URL.revokeObjectURL(url);
      });
    }
    mediaBlobCache.set(absPath, pending);
  }
  return pending;
}

export function invalidateMediaCache(): void {
  mediaBytesCache.clear();
  cachedTotalBytes = 0;
  mediaBlobCache.clear();
  for (const url of activeBlobUrls) {
    URL.revokeObjectURL(url);
  }
  activeBlobUrls.clear();
}

function joinPosix(dir: string, rel: string): string {
  const parts = (rel.startsWith("/") || /^[A-Za-z]:\//.test(rel) ? rel : `${dir}/${rel}`).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") {
      if (out.length > 1) out.pop();
    } else if (p !== "." && (p !== "" || out.length === 0)) {
      out.push(p);
    }
  }
  return out.join("/") || "/";
}

function normalizePosix(p: string): string {
  const replaced = p.replace(/\\/g, "/");
  return joinPosix("/", replaced.startsWith("/") || /^[A-Za-z]:\//.test(replaced) ? replaced : `/${replaced}`);
}

function dirnamePosix(p: string): string {
  const norm = normalizePosix(p);
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return "/";
  if (idx === 2 && norm[1] === ":") return norm.slice(0, 3);
  return norm.slice(0, idx);
}

function withinRoots(candidate: string, allowedRoots: readonly string[]): boolean {
  const norm = normalizePosix(candidate);
  return allowedRoots.some((rawRoot) => {
    const r = normalizePosix(rawRoot).replace(/\/+$/, "");
    if (!r || r === "/") return norm.startsWith("/");
    return norm === r || norm.startsWith(`${r}/`);
  });
}

function ancestorDirs(startDir: string, allowedRoots: readonly string[]): string[] {
  const out: string[] = [];
  let cur = normalizePosix(startDir);
  while (true) {
    if (withinRoots(cur, allowedRoots)) out.push(cur);
    const parent = dirnamePosix(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

async function probeWorkspaceFile(absPath: string, allowedRoots: readonly string[]): Promise<boolean> {
  if (!withinRoots(absPath, allowedRoots)) return false;
  if (editorsFor(absPath).length > 0) return true;
  if (!isTauri()) {
    const { docBackend } = await import("@/editor/core/backend");
    const mem = docBackend() as { files?: Map<string, string> };
    if (mem.files?.has(absPath)) return true;
  }
  return call(commands.fsProbe(absPath)).then(
    () => true,
    () => false,
  );
}

async function docsRootCandidateBases(entryDir: string, allowedRoots: readonly string[]): Promise<string[]> {
  const bases: string[] = [];
  for (const dir of ancestorDirs(entryDir, allowedRoots)) {
    let matched = false;
    for (const marker of DOC_ROOT_MARKERS) {
      // oxlint-disable-next-line no-await-in-loop -- lightweight docs root marker probe
      if (await probeWorkspaceFile(joinPosix(dir, marker), allowedRoots)) {
        matched = true;
        break;
      }
    }
    if (matched && !bases.includes(dir)) bases.push(dir);
  }
  for (const root of allowedRoots) {
    const norm = normalizePosix(root);
    if (!bases.includes(norm)) bases.push(norm);
  }
  return bases;
}

/**
 * Resolves a local or docs-root-relative (`/videos/...`, `/images/...`) asset path
 * referenced from `entryPath` inside `allowedRoots`.
 */
export async function resolveDocsRootAssetPath(
  entryPath: string,
  rawSrc: string,
  allowedRoots: readonly string[],
): Promise<string | null> {
  const trimmed = rawSrc.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return null;
  const qIdx = trimmed.search(/[?#]/);
  const clean = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  if (!clean) return null;

  const entryDir = dirnamePosix(entryPath);
  const candidates = clean.startsWith("/")
    ? (await docsRootCandidateBases(entryDir, allowedRoots)).map((b) => joinPosix(b, clean.replace(/^\/+/, "")))
    : [joinPosix(entryDir, clean)];

  for (const cand of candidates) {
    if (opensOtherShare(cand, clean, entryPath)) continue;
    // oxlint-disable-next-line no-await-in-loop -- tries docs root before workspace root
    if (await probeWorkspaceFile(cand, allowedRoots)) return cand;
  }
  return null;
}

/**
 * Resolves a docs-root-relative link (`/en/guide/agents`) in Safe Static Mode
 * to a `.mdx` / `.md` file inside `allowedRoots`.
 */
export async function resolveDocsRootDocLink(
  entryPath: string,
  rawHref: string,
  allowedRoots: readonly string[],
): Promise<{ path: string; anchor?: string; line?: number } | null> {
  const trimmed = rawHref.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  const [rawPath, frag] = trimmed.split("#", 2);
  if (!rawPath) return null;
  const cleanPath = rawPath.replace(/\?.*$/, "");
  const lineMatch = frag ? /^L(\d+)/.exec(frag) : null;
  const line = lineMatch ? Math.max(0, Number.parseInt(lineMatch[1]!, 10) - 1) : undefined;

  const entryDir = dirnamePosix(entryPath);
  const bases = await docsRootCandidateBases(entryDir, allowedRoots);
  for (const base of bases) {
    const joined = joinPosix(base, cleanPath.replace(/^\/+/, ""));
    for (const suffix of ["", ".mdx", ".md", "/index.mdx", "/index.md"]) {
      const cand = `${joined.replace(/\/+$/, "")}${suffix}`;
      if (opensOtherShare(cand, cleanPath, entryPath)) continue;
      // oxlint-disable-next-line no-await-in-loop -- deterministic extension fallback order
      if (await probeWorkspaceFile(cand, allowedRoots)) {
        return {
          path: cand,
          ...(line !== undefined ? { line } : frag ? { anchor: frag } : {}),
        };
      }
    }
  }
  return null;
}
