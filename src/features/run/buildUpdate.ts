import { tx } from "@/platform/i18n";
import type { JavaLaunchInfo, RunConfig } from "@/platform/ipc";
import { formatCompileErrors } from "@/platform/javaLaunch";
import { stripAnsi } from "@/ui/ansi";
import { upsertTask } from "@/workbench/tasks";
import { startRun, stopSession } from "./store";

const MAX_ERRORS = 10;

/**
 * A compiler error line of a Maven or Gradle build: Maven's `[ERROR] /p/A.java:[1,1] …`,
 * javac's `/p/A.java:1: error: …` and Kotlin's `e: file:///p/A.kt:1:1 …`.
 */
const COMPILE_ERROR = [
  /^\[ERROR\] .+\.(?:java|kt|groovy|scala):\[\d+,\d+\]/,
  /^.+\.(?:java|groovy|scala):\d+: error: /,
  /^e: .+\.kts?:\d+:\d+ /,
];

/** Extracts a concise status-bar progress line from Maven / Gradle output. */
function buildProgressLine(text: string): string | null {
  for (const raw of text.split("\n")) {
    const line = stripAnsi(raw).trim();
    const maven = /^\[INFO\]\s+(?:Building\s+|---\s+|Compiling\s+|Packaging\s+|Copying\s+)(.+)$/.exec(line);
    if (maven) return line.replace(/^\[INFO\]\s+/, "");
    const gradle = /^>\s+Task\s+(:[^\s]+.*)$/.exec(line);
    if (gradle) return gradle[1]!;
  }
  return null;
}

/** Collects the distinct compiler errors of a build's output, without colour codes; `lines()` keeps the first `MAX_ERRORS`. */
export function compileErrorCollector() {
  const errors: string[] = [];
  // Maven repeats each compiler error in its failure summary.
  const seen = new Set<string>();
  return {
    add(text: string) {
      for (const raw of text.split("\n")) {
        const line = stripAnsi(raw).trimEnd();
        if (seen.has(line) || !COMPILE_ERROR.some((re) => re.test(line))) continue;
        seen.add(line);
        if (seen.size <= MAX_ERRORS) errors.push(line);
      }
    },
    lines: () => (seen.size > MAX_ERRORS ? [...errors, `… and ${seen.size - MAX_ERRORS} more`] : errors),
  };
}

function failure(details: readonly string[]): Error {
  const title = tx("Application update build failed");
  return new Error(details.length ? `${title}\n${details.join("\n")}` : title);
}

export async function runUpdateBuild(build: RunConfig): Promise<void> {
  const taskId = `update-build:${build.id}`;
  let sessionId: string | null = null;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    if (sessionId) void stopSession(sessionId);
  };
  let finish!: (ok: boolean) => void;
  const exited = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const errors = compileErrorCollector();
  upsertTask({ id: taskId, title: build.name, message: null, fraction: null, done: false, cancel });
  try {
    // The update's progress lives in its task, and its console opens with the Run window when
    // wanted: a build that a frame deactivation started must not bring the window up itself.
    const session = await startRun(build, undefined, undefined, {
      noDevice: true,
      show: false,
      onLine: (text) => {
        errors.add(text);
        const progress = buildProgressLine(text);
        if (progress)
          upsertTask({ id: taskId, title: build.name, message: progress, fraction: null, done: false, cancel });
      },
      onExit: (code, stopped) => finish(code === 0 && !stopped),
    });
    sessionId = session?.id ?? null;
    if (cancelled && sessionId) await stopSession(sessionId);
    if (!session || session.status === "failed" || !(await exited) || cancelled) throw failure(errors.lines());
  } finally {
    upsertTask({ id: taskId, title: build.name, message: null, fraction: 1, done: true });
  }
}

/** The error for an update whose Java build failed, with the compiler's errors so the user sees what to fix. */
export function updateBuildError(info: JavaLaunchInfo): Error {
  const errors = formatCompileErrors(info).trimEnd();
  return failure(errors ? errors.split("\n") : []);
}
