import { toBase64 } from "@/platform/base64";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import { maybeEditorService } from "@/workbench/contributions";
import { invalidateMediaCache, previewRoots } from "../previewMedia";
import { reportPreview } from "./isolatedPreview";
import type { MdxBundlePayload } from "./mdxTypes";

export type MdxOperation =
  | { kind: "bundle" }
  | { kind: "image" | "media"; src: string }
  | { kind: "workspaceLink"; href: string }
  | { kind: "openExternal"; href: string }
  | { kind: "refresh" };

export interface MdxReply {
  chunk: string;
  done: boolean;
}

type MdxResponse = { result: unknown } | { error: unknown };

let nextRequest = 0;
const responses = new Map<number, (reply: MdxReply) => void>();

function requestIsolatedMdx<T>(operation: MdxOperation): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = ++nextRequest;
    const chunks: string[] = [];
    const stop = () => {
      clearTimeout(timeout);
      responses.delete(request);
    };
    const fail = (error: unknown) => {
      stop();
      reject(error);
    };
    const timeout = setTimeout(() => fail(new Error("The editor did not respond to the MDX preview")), 30000);
    responses.set(request, ({ chunk, done }) => {
      chunks.push(chunk);
      if (!done) return;
      stop();
      try {
        const response = JSON.parse(chunks.join("")) as MdxResponse;
        if ("error" in response) reject(response.error);
        else resolve(response.result as T);
      } catch (error) {
        reject(error);
      }
    });
    void reportPreview({ type: "mdxRequest", request, operation }).catch(fail);
  });
}

export function receiveIsolatedMdx(request: number, reply: MdxReply): void {
  responses.get(request)?.(reply);
}

export async function answerIsolatedMdx(
  operation: MdxOperation,
  filePath: string,
  source: () => string | undefined,
  isActive: () => boolean,
  reply: (part: MdxReply) => Promise<void>,
): Promise<void> {
  const project = useProject.getState().project;
  const active = () =>
    isActive() &&
    !!project?.trusted &&
    useProject.getState().project?.root === project.root &&
    useProject.getState().project?.trusted === true;
  if (!active()) return;
  const resolve = async (): Promise<unknown> => {
    switch (operation.kind) {
      case "refresh":
        invalidateMediaCache();
        return null;
      case "openExternal":
        if (typeof operation.href === "string") await openExternalUrl(operation.href);
        return null;
    }
    const compiler = await import("./mdxCompiler");
    if (!active()) return null;
    const fs = compiler.createDefaultMdxFs(previewRoots(project, filePath));
    switch (operation.kind) {
      case "bundle": {
        const sourceText = source();
        if (sourceText === undefined) throw new Error("The MDX document is closed");
        return compiler.resolveAndBundleMdx({ sourceText, entryPath: filePath, fs });
      }
      case "workspaceLink": {
        if (typeof operation.href !== "string") return null;
        const target = await compiler.resolveMdxWorkspaceLink(fs, filePath, operation.href);
        if (target && active()) {
          await maybeEditorService()?.openFile(target.path, {
            focus: true,
            ...(target.line === undefined ? {} : { selection: { line: target.line, col: 0 } }),
          });
        }
        return null;
      }
      case "image":
        return typeof operation.src === "string" ? compiler.resolveMdxImageDataUrl(fs, filePath, operation.src) : null;
      case "media": {
        if (typeof operation.src !== "string") return null;
        const media = await compiler.resolveMdxMediaBytes(fs, filePath, operation.src);
        return media && { bytes: toBase64(media.bytes), mime: media.mime };
      }
    }
  };
  let response: MdxResponse;
  try {
    response = { result: await resolve() };
  } catch (error) {
    response = { error: error instanceof Error ? { kind: "compile", message: error.message, filePath } : error };
  }
  const json = JSON.stringify(response);
  const partSize = 1024 * 1024;
  for (let offset = 0; offset < json.length && active(); offset += partSize) {
    const end = offset + partSize;
    // The receiver concatenates these chunks in order before parsing.
    // oxlint-disable-next-line no-await-in-loop
    await reply({ chunk: json.slice(offset, end), done: end >= json.length });
  }
}

export const isolatedMdx = {
  bundle: () => requestIsolatedMdx<MdxBundlePayload>({ kind: "bundle" }),
  image: (src: string) => requestIsolatedMdx<string | null>({ kind: "image", src }),
  media: async (src: string) => {
    const media = await requestIsolatedMdx<{ bytes: string; mime: string } | null>({ kind: "media", src });
    return media && { bytes: Uint8Array.from(atob(media.bytes), (char) => char.charCodeAt(0)), mime: media.mime };
  },
  workspaceLink: (href: string) => requestIsolatedMdx<null>({ kind: "workspaceLink", href }),
  openExternal: (href: string) => requestIsolatedMdx<null>({ kind: "openExternal", href }),
  refresh: () => requestIsolatedMdx<null>({ kind: "refresh" }),
};
