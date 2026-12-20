/**
 * Python's `python -m unittest`: the IDE's reporter (`unittestReporter.py`, handed over in an
 * environment variable) runs in its place with the same arguments, and prints a record per
 * finished test and subtest (`records.ts`) next to unittest's own console output. Tests are
 * reported as `[module, Class, test, subtest]`; reruns select them with unittest's own `-k` patterns.
 */
import { formatArgs } from "@/platform/commandLine";
import type { RunConfig } from "@/platform/ipc";
import REPORTER_SOURCE from "./unittestReporter.py?raw";

/** Index of `-m` when `unittest` follows it, else -1. */
export function unittestAt(args: readonly string[]): number {
  return args.findIndex((a, i) => a === "-m" && args[i + 1] === "unittest");
}

/** The environment variable the reporter's source reaches Python in; the command line stays short. */
export const REPORTER_VAR = "OPENIDEA_UNITTEST_REPORTER";
const BOOTSTRAP = `import os; exec(os.environ.pop("${REPORTER_VAR}"))`;

/** `config` with `-m unittest` replaced by the IDE's reporter; unchanged when it doesn't run unittest. */
export function withUnittestReporter<T extends { args: string[]; env?: Record<string, string> }>(config: T): T {
  const at = unittestAt(config.args);
  if (at < 0) return config;
  return {
    ...config,
    args: [...config.args.slice(0, at), "-c", BOOTSTRAP, ...config.args.slice(at + 2)],
    env: { ...config.env, [REPORTER_VAR]: REPORTER_SOURCE },
  };
}

/**
 * `args` running only the tests at `paths` (tree paths): a `-k` pattern per test in place of the
 * run's own. A pattern with a wildcard matches the whole test id (`module.Class.test`), so
 * `*.test_a` doesn't also run `test_ab`; a class or module fixture runs all of its tests.
 */
export function unittestRerunArgs(args: readonly string[], paths: readonly string[][]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-k") i++;
    else if (!args[i]!.startsWith("-k")) kept.push(args[i]!);
  }
  const ids = [...new Set(paths.map((p) => p.slice(0, 3).join(".") + (p.length < 3 ? ".*" : "")))];
  return [...kept, ...ids.flatMap((id) => ["-k", `*${id}`])];
}

/** unittest options taking a value; the others are flags. */
const VALUE_OPTIONS = new Set(["-k", "--durations"]);
/** `discover`'s options; its positional arguments are the start folder, the pattern and the top-level folder. */
const DISCOVER_OPTIONS: Record<string, "start" | "pattern" | "top"> = {
  "-s": "start",
  "--start-directory": "start",
  "-p": "pattern",
  "--pattern": "pattern",
  "-t": "top",
  "--top-level-directory": "top",
};
const DISCOVER_POSITIONALS = ["start", "pattern", "top"] as const;

/**
 * A unittest configuration narrowed to a `module` (a dotted name) or a `folder` (discovered): its own test names
 * and `discover` folders are replaced, the launcher, options and a `discover` pattern kept. The top-level folder
 * belongs to the saved start folder: the reporter works out the selected folder's own. A command line without
 * `-m unittest` gets the selection appended.
 */
export function unittestSelection(
  config: RunConfig,
  select: { module: string } | { folder: string },
): Pick<RunConfig, "args" | "params"> {
  const target = "module" in select ? [select.module] : ["discover", "-s", select.folder];
  const at = unittestAt(config.args);
  if (at < 0) return { args: [...config.args, ...target] };
  const rest = config.args.slice(at + 2);
  const discover = rest[0] === "discover";
  const options: string[] = [];
  let pattern: string | undefined;
  for (let i = discover ? 1 : 0, positional = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("-")) {
      if (discover && DISCOVER_POSITIONALS[positional++] === "pattern") pattern = arg;
      continue;
    }
    const eq = arg.indexOf("=");
    const long = arg.startsWith("--");
    const role = discover
      ? DISCOVER_OPTIONS[long ? arg.slice(0, eq < 0 ? arg.length : eq) : arg.slice(0, 2)]
      : undefined;
    if (role) {
      const value = (long ? (eq < 0 ? undefined : arg.slice(eq + 1)) : arg.slice(2) || undefined) ?? rest[++i];
      if (role === "pattern") pattern = value;
      continue;
    }
    options.push(arg);
    if (VALUE_OPTIONS.has(arg) && i + 1 < rest.length) options.push(rest[++i]!);
  }
  if ("folder" in select && pattern !== undefined) target.push("-p", pattern);
  // The target comes first, as the configuration form writes it: unittest reads `discover` only there.
  const args = [...config.args.slice(0, at + 2), ...target, ...options];
  return config.params?.target === undefined
    ? { args }
    : { args, params: { ...config.params, target: formatArgs(target), options: formatArgs(options) } };
}
