/** Save Response…: persists the raw response body (binary or text) via the host save dialog. */
import type { Action } from "@/platform/actions";
import { chooseSavePath } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { notifications, showStatusInfo } from "@/workbench/contributions";

export const SAVE_RESPONSE_BODY = "http.saveResponseBody";

/** Exchange metadata needed to save a response body and suggest a sensible filename. */
export interface SaveResponseBodyArg {
  id: string;
  url: string;
  headers: readonly [string, string][];
  contentType?: string | null;
}

const MIME_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/gzip": "gz",
  "application/x-gzip": "gz",
  "application/x-tar": "tar",
  "application/x-7z-compressed": "7z",
  "application/x-rar-compressed": "rar",
  "application/json": "json",
  "application/xml": "xml",
  "application/wasm": "wasm",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/html": "html",
  "text/xml": "xml",
  "text/csv": "csv",
  "text/plain": "txt",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

/** Keeps only the leaf filename without directory traversal or illegal filesystem characters. */
function sanitizeFilename(raw: string): string | null {
  const leaf = raw.trim().split(/[/\\]/).pop() ?? "";
  let cleaned = "";
  for (const ch of leaf) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f || '<>:"|?*'.includes(ch) ? "_" : ch;
  }
  cleaned = cleaned.trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  return cleaned;
}

/** Extracts `filename*=` (RFC 5987) or `filename=` from a `Content-Disposition` response header. */
export function dispositionFilename(headers: readonly [string, string][]): string | null {
  const header = headers.find(([name]) => name.toLowerCase() === "content-disposition")?.[1];
  if (!header) return null;

  const extMatch = /(?:^|;\s*)filename\*\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(header);
  if (extMatch) {
    const rawValue = (extMatch[1] ?? extMatch[2] ?? "").trim();
    const parts = rawValue.split("'");
    const encoded = parts.length >= 3 ? parts.slice(2).join("'") : rawValue;
    try {
      const latin1 = parts.length >= 3 && parts[0]?.toLowerCase() === "iso-8859-1";
      const value = latin1
        ? encoded.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
        : decodeURIComponent(encoded);
      const decoded = sanitizeFilename(value);
      if (decoded) return decoded;
    } catch {
      const fallback = sanitizeFilename(encoded);
      if (fallback) return fallback;
    }
  }

  const plainMatch = /(?:^|;\s*)filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\r\n]+))/i.exec(header);
  if (plainMatch) {
    const rawValue = plainMatch[1] !== undefined ? plainMatch[1].replace(/\\(.)/g, "$1") : (plainMatch[2] ?? "");
    const sanitized = sanitizeFilename(rawValue);
    if (sanitized) return sanitized;
  }

  return null;
}

function extensionForContentType(contentType: string | null | undefined): string {
  const essence = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!essence) return "bin";
  if (MIME_EXTENSIONS[essence]) return MIME_EXTENSIONS[essence]!;
  if (essence.endsWith("+json")) return "json";
  if (essence.endsWith("+xml")) return "xml";
  if (essence.startsWith("text/")) return "txt";
  return "bin";
}

/** Suggests a safe default filename from `Content-Disposition`, the URL path, or `Content-Type`. */
export function suggestedFilename(
  url: string,
  headers: readonly [string, string][],
  contentType?: string | null,
): string {
  const fromDisposition = dispositionFilename(headers);
  if (fromDisposition) return fromDisposition;

  try {
    const { pathname } = new URL(url);
    const segment = pathname.split("/").filter(Boolean).pop();
    if (segment) {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        // Keep raw segment if percent-encoding is malformed.
      }
      const sanitized = sanitizeFilename(decoded);
      if (sanitized && /\.[a-z0-9]{1,10}$/i.test(sanitized)) return sanitized;
    }
  } catch {
    // Non-URL string; fall back to Content-Type.
  }

  return `response.${extensionForContentType(contentType)}`;
}

function saveTarget(arg: unknown): SaveResponseBodyArg | null {
  if (!arg || typeof arg !== "object") return null;
  const { id, url, headers, contentType } = arg as Partial<SaveResponseBodyArg>;
  if (typeof id !== "string" || !id || typeof url !== "string" || !Array.isArray(headers)) return null;
  return { id, url, headers, contentType: typeof contentType === "string" ? contentType : null };
}

export async function saveResponseBody(arg: unknown): Promise<void> {
  const target = saveTarget(arg);
  if (!target) return;
  let path: string | null;
  try {
    path = await chooseSavePath({
      title: tx("Save Response"),
      defaultPath: suggestedFilename(target.url, target.headers, target.contentType),
    });
  } catch (error) {
    notifications().notify({
      level: "error",
      title: tx("Cannot save the response"),
      body: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (!path) return;
  try {
    await call(commands.httpSaveResponse(target.id, path));
  } catch (error) {
    notifications().notify({
      level: "error",
      title: tx("Cannot save the response"),
      body: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  showStatusInfo(tx`Saved response to ${path}`);
}

export const saveResponseBodyAction: Action = {
  id: SAVE_RESPONSE_BODY,
  title: "Save Response…",
  category: "Tools",
  icon: "download",
  keywords: ["http client", "response", "save", "download", "export"],
  hidden: true,
  enabled: ({ arg }) => saveTarget(arg) !== null,
  run: ({ arg }) => saveResponseBody(arg),
};
