/** State of the Create Class dialog shown by the "Create class 'X'" quick fix. */
import type { EditorView } from "@codemirror/view";
import { create } from "zustand";

export type CreateTypeKind = "class" | "interface" | "enum" | "record" | "annotation";

export interface JavaCreateClassRoot {
  path: string;
  label: string;
}

export interface JavaCreateClassResult {
  packageName: string;
  root: string;
}

export interface JavaCreateClassRequest {
  seq: number;
  view: EditorView;
  name: string;
  kind: CreateTypeKind;
  currentPackage: string;
  roots: JavaCreateClassRoot[];
  defaultRoot: string;
  loadPackages: () => Promise<string[]>;
  resolve: (result: JavaCreateClassResult | null) => void;
}

export const JAVA_CREATE_CLASS_DIALOG_ID = "editor-lsp.javaCreateClassDialog";

export const useJavaCreateClassDialog = create<{ request: JavaCreateClassRequest | null }>(() => ({ request: null }));

let seq = 0;

export function chooseJavaCreateClass(
  view: EditorView,
  request: Omit<JavaCreateClassRequest, "seq" | "view" | "resolve">,
): Promise<JavaCreateClassResult | null> {
  useJavaCreateClassDialog.getState().request?.resolve(null);
  return new Promise((resolve) => {
    useJavaCreateClassDialog.setState({ request: { seq: ++seq, view, resolve, ...request } });
  });
}
