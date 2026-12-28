/** Frame list presentation: library frames collapse into "… N library frames hidden". */
import type { StackFrame } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { workflowSettings } from "@/platform/workflowSettings";
import { basename } from "@/platform/project";
import type { DebugSession } from "./state";

const PACKAGE_PATH =
  /\/(node_modules|site-packages|dist-packages|\.cargo\/registry|\.rustup|rustc\/[0-9a-f]+|go\/pkg\/mod|\.m2\/repository|\.gradle\/caches)(?=\/)|<node_internals>/g;
const SYSTEM_PATH = /^\/(usr|opt|Library|System)\//;

export function isLibraryFrame(frame: StackFrame, root: string | null): boolean {
  if (frame.presentationHint === "subtle" || frame.presentationHint === "deemphasize") return true;
  if (!frame.path) return true;
  if (root && !frame.path.startsWith(root + "/")) return true;
  if (!root && SYSTEM_PATH.test(frame.path)) return true;
  // The project itself may be in a package folder: only a folder below the project counts.
  const start = root?.length ?? 0;
  return [...frame.path.matchAll(PACKAGE_PATH)].some((m) => m.index + m[0].length > start);
}

export type FrameItem =
  | { kind: "frame"; frame: StackFrame; library: boolean }
  | { kind: "hidden"; count: number; key: string };

/**
 * Groups runs of library frames. The selected frame and the first frame are
 * always shown; `showAll` disables collapsing.
 */
export function groupFrames(
  frames: readonly StackFrame[],
  root: string | null,
  selected: number | null,
  showAll: boolean,
): FrameItem[] {
  const out: FrameItem[] = [];
  let run: StackFrame[] = [];
  const flush = () => {
    if (!run.length) return;
    if (run.length === 1) out.push({ kind: "frame", frame: run[0]!, library: true });
    else out.push({ kind: "hidden", count: run.length, key: `hidden:${run[0]!.id}` });
    run = [];
  };
  frames.forEach((f, i) => {
    const library = isLibraryFrame(f, root);
    if (!library || showAll || i === 0 || f.id === selected) {
      flush();
      out.push({ kind: "frame", frame: f, library });
    } else {
      run.push(f);
    }
  });
  flush();
  return out;
}

/** `create:22` — frame name (last segment) and 1-based line. */
export function frameLabel(f: StackFrame): string {
  return f.line >= 0 && f.path ? `${f.name}:${f.line + 1}` : f.name;
}

/** Why the selected frame shows no source (no symbols, no downloadable source, a failed download), or decompiled code. */
export function frameSourceNote(session: DebugSession): string | null {
  const frame = session.frames.find((f) => f.id === session.selectedFrame);
  if (!frame) return null;
  const error = session.sourceError?.frame === frame.id ? session.sourceError.message : null;
  if (error) return tx`Could not download the source: ${error}`;
  const module = frame.module ?? tx("this module");
  if (frame.decompiled) return tx`Decompiled from ${module} by ILSpy: it has no symbols or source.`;
  if (frame.missingSource === "symbols")
    return workflowSettings().debugger.skipLibraryCode
      ? tx`No symbols loaded for ${module}. Turn off "Do not step into library scripts" to download them from the symbol servers.`
      : tx`No symbols loaded for ${module}. The Console shows what the symbol download found.`;
  if (frame.missingSource === "file" && frame.path) return tx`Source file not found: ${frame.path}`;
  if (frame.missingSource === "source" && frame.path)
    return tx`No source for ${basename(frame.path)}: its symbols don't say where to download it.`;
  return null;
}
