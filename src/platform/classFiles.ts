import { hasMappedJavaBreakpoints, isDecompiledLibraryStub } from "./libraryOrigin";

/** Compiled Java files are resolved before the binary viewer, at every opening entry. */
export function isClassFile(path: string): boolean {
  return !path.startsWith("jdt:") && !path.startsWith("plugin-diff:/") && /\.class$/i.test(path);
}

export function classFileBreakpointReason(path: string): string | null {
  if (isClassFile(path)) return "Breakpoints are not supported in output classes without source code.";
  if (isDecompiledLibraryStub(path) && !hasMappedJavaBreakpoints(path))
    return "Breakpoints are not supported in decompiled stubs without source code.";
  return null;
}
