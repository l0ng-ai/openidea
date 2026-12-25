import { formatArgs, parseArgs } from "@/platform/commandLine";
import type { RunConfigTypeContribution } from "@/workbench/contributions";
import { commandName } from "./commandName";
import { runTemplate } from "./runTemplates";
import { libtestOptions, withoutCargoTargets } from "./testing/cargoRerun";

const GLOBAL_TEST_ARGS = "openidea.run.cargo.testArgs";

export function globalCargoTestArgs(): string {
  try {
    return globalThis.localStorage?.getItem(GLOBAL_TEST_ARGS) ?? "";
  } catch {
    return "";
  }
}

export function saveGlobalCargoTestArgs(value: string): void {
  if (value.trim()) localStorage.setItem(GLOBAL_TEST_ARGS, value);
  else localStorage.removeItem(GLOBAL_TEST_ARGS);
}

export function isCargoTest(args: string[]): boolean {
  const subcommand = args[args[0]?.startsWith("+") ? 1 : 0];
  return subcommand === "test" || subcommand === "t";
}

/** One explicit option overrides its default, but different --skip values accumulate. */
function optionKey(option: string[]): string {
  const key = option[0]!.startsWith("--") ? option[0]!.split("=", 1)[0]! : option[0]!;
  return key === "--skip" ? option.join("=") : key;
}

/** Cargo target selectors precede the separator, libtest options follow it. */
export function cargoTestArgs(args: string[], target: string[] = [], testArgs?: string): string[] {
  const split = args.indexOf("--");
  let before = split < 0 ? args : args.slice(0, split);
  const after = split < 0 ? [] : args.slice(split + 1);
  if (isCargoTest(args)) {
    if (target.length) before = withoutCargoTargets(before);
    const defaults = parseArgs(testArgs ?? (runTemplate("cargo")?.params?.testArgs?.trim() || globalCargoTestArgs()));
    const seen = new Set(libtestOptions(after, true).map(optionKey));
    for (const option of libtestOptions(defaults, testArgs !== undefined)) {
      const key = optionKey(option);
      if (seen.has(key)) continue;
      seen.add(key);
      after.push(...option);
    }
  }
  return [...before, ...target, ...(split >= 0 || after.length ? ["--", ...after] : [])];
}

export const cargoType: RunConfigTypeContribution = {
  id: "cargo",
  label: "Cargo",
  icon: "file-cargo",
  debugAdapter: "codelldb",
  defaults: { command: "test" },
  fields: [
    { key: "command", label: "Cargo command", required: true, mono: true, placeholder: "test" },
    {
      key: "testArgs",
      label: "Test arguments",
      mono: true,
      placeholder: "--nocapture",
      hint: "Passed after -- for cargo test.",
    },
  ],
  commandLine(p) {
    const args = parseArgs(p.command ?? "");
    return { command: p.executable || "cargo", args: cargoTestArgs(args, [], p.testArgs ?? "") };
  },
  paramsFrom(c) {
    if (commandName(c.command) !== "cargo") return null;
    const split = isCargoTest(c.args) ? c.args.indexOf("--") : -1;
    return {
      executable: c.command,
      command: formatArgs(split < 0 ? c.args : c.args.slice(0, split)),
      testArgs: split < 0 ? "" : formatArgs(c.args.slice(split + 1)),
    };
  },
};
