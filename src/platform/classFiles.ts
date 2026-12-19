import { isDecompiledLibraryStub } from "./libraryOrigin";

/** Compiled Java files are resolved before the binary viewer, at every opening entry. */
export function isClassFile(path: string): boolean {
  return !path.startsWith("jdt:") && !path.startsWith("plugin-diff:/") && /\.class$/i.test(path);
}

/**
 * A Java source inside a library archive (`<jdk>/lib/src.zip!/java.base/java/util/List.java`).
 * No language server knows the entry: it opens as the server's own document of that class.
 */
export function isLibraryJavaSource(path: string): boolean {
  return /![\\/].+\.java$/i.test(path) && !/^[a-z][a-z0-9+.-]+:/i.test(path);
}

export function classFileBreakpointReason(path: string): string | null {
  if (isClassFile(path)) return "Breakpoints are not supported in output classes without source code.";
  if (isDecompiledLibraryStub(path)) return "Breakpoints are not supported in decompiled stubs without source code.";
  return null;
}
