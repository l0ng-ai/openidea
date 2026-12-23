/** Go test flags can occur before or after package targets; binary arguments start at -args. */
const BOOLEAN_FLAGS = new Set([
  "-a",
  "-n",
  "-race",
  "-msan",
  "-asan",
  "-cover",
  "-linkshared",
  "-modcacherw",
  "-trimpath",
  "-v",
  "-work",
  "-x",
  "-json",
  "-c",
  "-i",
  "-short",
  "-failfast",
  "-benchmem",
  "-fullpath",
  "-buildvcs",
]);

/** go run accepts one package or consecutive source files, then the program's own arguments. */
export function goRunTargets(args: readonly string[]): string[] {
  let i = 1;
  while (args[i]?.startsWith("-")) {
    const arg = args[i++]!;
    if (arg === "--") break;
    const flag = arg.replace(/^--/, "-");
    if (flag === "-C" || flag.startsWith("-C=")) return []; // Changes the base directory.
    if (!flag.includes("=") && !BOOLEAN_FLAGS.has(flag)) i++;
  }
  if (i >= args.length) return [];
  if (!args[i]!.endsWith(".go")) return [args[i]!];
  const start = i;
  while (args[i]?.endsWith(".go")) i++;
  return args.slice(start, i);
}

export function goTestParts(args: readonly string[]) {
  const flags: string[] = [];
  const targets: string[] = [];
  let program: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-args" || arg === "--") {
      program = args.slice(i);
      break;
    }
    if (arg.startsWith("-")) {
      flags.push(arg);
      if (!arg.includes("=") && !BOOLEAN_FLAGS.has(arg.replace(/^-test\./, "-")) && args[i + 1] !== undefined)
        flags.push(args[++i]!);
    } else targets.push(arg);
  }
  return { flags, targets, program };
}

export function withoutGoSelection(flags: readonly string[]): string[] {
  const out: string[] = [];
  let program = false;
  for (let i = 0; i < flags.length; i++) {
    const arg = flags[i]!;
    if (arg === "--") {
      out.push(...flags.slice(i));
      break;
    }
    if (arg === "-args") program = true;
    const selector = program ? /^-test\.(run|skip|bench|fuzz)(=|$)/ : /^-(?:test\.)?(run|skip|bench|fuzz)(=|$)/;
    const match = selector.exec(arg);
    if (match) {
      if (match[2] !== "=") i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}
