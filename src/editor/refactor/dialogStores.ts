/**
 * What the refactoring dialogs show. Apart from the refactorings, so the hosts registered at
 * start-up know when a dialog opens without loading them.
 */
import { create } from "zustand";
import type { InterfaceRequest } from "./extractInterface";
import type { HierarchyRequest } from "./hierarchy";
import type { PythonMoveRequest } from "./pythonMove";
import type { SignatureRequest } from "./signature";

export const useExtractInterfaceDialog = create<{ request: InterfaceRequest | null }>(() => ({ request: null }));
export const useHierarchyDialog = create<{ request: HierarchyRequest | null }>(() => ({ request: null }));
export const usePythonMoveDialog = create<{ request: PythonMoveRequest | null }>(() => ({ request: null }));
export const useSignatureDialog = create<{ request: SignatureRequest | null }>(() => ({ request: null }));
