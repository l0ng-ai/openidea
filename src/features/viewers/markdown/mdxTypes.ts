export const MDX_FRAME_TAG = "openidea-mdx-preview";

export type MdxModuleKind = "factory" | "json" | "css" | "asset" | "noop";

export interface MdxSerializedModule {
  id: string;
  kind: MdxModuleKind;
  cjsCode?: string;
  jsonValue?: unknown;
  cssText?: string;
  dataUrl?: string;
  /** Raw `require("...")` specifier -> resolved module `id` */
  deps: Record<string, string>;
}

export interface MdxBundlePayload {
  entryId: string;
  modules: Record<string, MdxSerializedModule>;
  globalStyles?: Array<{ id: string; cssText: string }>;
  frontmatter: Record<string, unknown>;
  dependencyCount: number;
}

export interface MdxPreviewError {
  kind: "compile" | "module" | "runtime";
  message: string;
  filePath?: string;
  line?: number;
  column?: number;
  codeFrame?: string;
  stack?: string;
}

export type MdxMermaidResult = { svg: string; width?: number } | { error: string };

export interface MdxMediaPayload {
  bytes: Uint8Array;
  mime: string;
}
