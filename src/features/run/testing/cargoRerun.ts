/** Arguments of a `cargo test` / `cargo nextest` run narrowed to tests of the results tree. */

/** Options of `cargo test` and `cargo nextest run` whose value may be the next argument. */
const CARGO_VALUES = new Set(
  (
    "-p --package --exclude --bin --example --test --bench -F --features --target --target-dir --profile " +
    "--cargo-profile -j --jobs --build-jobs --message-format --cargo-message-format --color --config -Z -C " +
    "-m --manifest-path --lockfile-path -P -E --filterset --filter-expr --run-ignored --partition --test-threads " +
    "--retries --flaky-result --max-fail --no-tests --failure-output --success-output --status-level " +
    "--final-status-level --show-progress --archive-file --config-file --user-config-file --tool-config-file"
  ).split(" "),
);
const LIBTEST_VALUES = new Set("--test-threads --skip --color --format --logfile --shuffle-seed -Z".split(" "));

const PACKAGES = /^(?:-p.*|--package|--workspace|--all|--exclude)$/;
const TARGETS = /^--(?:lib|bins?|tests?|examples?|benches|bench|all-targets|doc)$/;
const FEATURES = /^(?:-F.*|--features)$/;
const FILTERSET = /^(?:-E.*|--filterset|--filter-expr)$/;
const DOC_TESTS = /^Doc-tests /;

/** An option with its value, if any, as the arguments that spell it. */
type Option = string[];

const nameOf = (option: Option) => option[0]!.replace(/^(--[^=]+)=.*$/, "$1");

/** Group options with their values, leaving out positional test filters unless requested. */
function optionsOf(args: string[], values: ReadonlySet<string>, keepFilters = false): Option[] {
  const out: Option[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!keepFilters && !a.startsWith("-")) continue;
    // `-rp app` is `-r -p app`.
    const value = values.has(a.replace(/^-[qrv]+(?=\w$)/, "-")) ? args[i + 1] : undefined;
    out.push(value === undefined || value.startsWith("-") ? [a] : [a, args[++i]!]);
  }
  return out;
}

/** What follows a cargo subcommand, up to `--`: options with their values, and positional arguments alone. */
export const cargoArguments = (args: string[]): Option[] => optionsOf(args, CARGO_VALUES, true);

/** Cargo unions target selectors. An explicit gutter target replaces the base selection. */
export function withoutCargoTargets(args: string[]): string[] {
  return optionsOf(args, CARGO_VALUES, true)
    .filter((option) => !TARGETS.test(nameOf(option)))
    .flat();
}

/** Keep each libtest option with its value. The gutter supplies its own filters and matching mode. */
export function libtestOptions(args: string[], keepFilters = false): Option[] {
  return optionsOf(args, LIBTEST_VALUES, keepFilters).filter(
    ([key, value]) =>
      key !== "--" && (keepFilters || key !== "--exact") && (!LIBTEST_VALUES.has(key!) || value !== undefined),
  );
}

/** Narrow a test configuration without mistaking package names or --skip values for filters. */
export function cargoTargetArgs(args: string[], filter: string[]): string[] {
  const split = args.indexOf("--");
  const before = split < 0 ? args : args.slice(0, split);
  const after = split < 0 ? [] : args.slice(split + 1);
  const start = before[0]?.startsWith("+") ? 2 : 1;
  const head = before.slice(0, start);
  const test = ["test", "t"].includes(head.at(-1)!);
  const selection = [...filter];
  const options = optionsOf(before.slice(start), CARGO_VALUES, true);
  for (const option of options) {
    if (option[0] === selection[0]) selection.shift();
    else if (test && !option[0]!.startsWith("-")) continue;
    head.push(...option);
  }
  const tests = libtestOptions(after, true).filter(
    ([key]) => key!.startsWith("-") && (key !== "--exact" || filter.includes(key)),
  );
  if (tests.some(([key]) => key === "--exact")) selection.pop();
  return [...head, "--", ...selection, ...tests.flat()];
}

/** Cargo names crates with `_` where its target may have `-`; its selectors take globs. */
const glob = (crate: string) => crate.replace(/_/g, "[-_]");

/** What selects the test binary a results root stands for: its package, when known, and its target. */
interface Selector {
  package: string[];
  target: string[];
}

/** `file (-p pkg --test name)` once cargo named it, else `file (crate)` (see `cargoParser`). */
function cargoSelector(root: string): Selector {
  const named = / \(-p (\S+) (--\S+)(?: (\S+))?\)$/.exec(root);
  if (named) return { package: ["-p", named[1]!], target: named.slice(2).filter(Boolean) };
  const m = /^(.+) \(([^()\s]+?)(?:-[0-9a-f]+)?\)$/.exec(root);
  const file = m?.[1]!.replace(/\\/g, "/") ?? "";
  const target = () => {
    if (file === "src/lib.rs") return ["--lib"];
    if (file === "src/main.rs" || file.startsWith("src/bin/")) return ["--bin", glob(m![2]!)];
    return file.startsWith("tests/") ? ["--test", glob(m![2]!)] : [];
  };
  return { package: [], target: target() };
}

/** A nextest binary id: `pkg` (its library), `pkg::test`, `pkg::bin/name`… */
function nextestSelector(root: string): Selector {
  const [pkg, binary] = root.split("::");
  if (!pkg) return { package: [], target: [] };
  const [kind, name] = !binary ? ["lib"] : binary.includes("/") ? binary.split("/") : ["test", binary];
  return { package: ["-p", pkg], target: name ? [`--${kind}`, name] : [`--${kind}`] };
}

const isNextest = (base: string[]) => base.includes("nextest");

/** Paths of one key share a run: `cargo test` gives its name filters to every test binary it starts. */
export function cargoRunOf(base: string[], path: string[]): string {
  return !isNextest(base) && path.length > 1 && / \([^()]+\)$/.test(path[0]!) ? path[0]! : "";
}

/** Doctests can't be selected: rustdoc splits their names (`src/lib.rs - f (line 3)`) at spaces. */
export const isCargoDoctest = (path: string[]) => DOC_TESTS.test(path[0] ?? "");

const BENCH_OPTIONS = [
  PACKAGES,
  FEATURES,
  /^(?:-Z.*|--(?:lib|bins?|all-features|no-default-features|manifest-path|config|target|target-dir|locked|offline|frozen))$/,
];

/** `cargo bench` with what a `cargo test` / `cargo nextest` run builds and how, without its choice of tests. */
export function cargoBenchArgs(base: string[]): string[] {
  const dashes = base.indexOf("--");
  const before = dashes < 0 ? base : base.slice(0, dashes);
  const options = optionsOf(before, CARGO_VALUES).filter((o) => BENCH_OPTIONS.some((re) => re.test(nameOf(o))));
  return [...(before[0]?.startsWith("+") ? [before[0]] : []), "bench", ...options.flat()];
}

/** Paths are `[root, ...module::name parts]`, the root a test binary; a lone part is a test's name. */
export function cargoRerunArgs(base: string[], paths: string[][]): string[] | null {
  const tests = paths.filter((p) => !isCargoDoctest(p));
  if (!tests.length) return null;
  const nameOfTest = (p: string[]) => (p.length > 1 ? p.slice(1) : p).join("::");
  const names = [...new Set(tests.map(nameOfTest))];
  const dashes = base.indexOf("--");
  const before = dashes < 0 ? base : base.slice(0, dashes);
  const after = optionsOf(dashes < 0 ? [] : base.slice(dashes + 1), LIBTEST_VALUES).filter((o) => o[0] !== "--exact");
  const command = before.findIndex((a) => /^(?:test|t|bench|nextest)$/.test(a));
  // An alias or another tool's subcommand: its options are unknown.
  if (command < 0) return [...before, "--", ...after.flat(), ...names, "--exact"];
  const nextest = isNextest(before);
  const head = before.slice(0, command + (nextest ? 2 : 1));
  let options = optionsOf(before.slice(head.length), CARGO_VALUES).filter((o) => !FILTERSET.test(nameOf(o)));
  const roots = new Set(tests.map((p) => (p.length > 1 ? p[0]! : "")));
  if (nextest && roots.size > 1) {
    const literal = (s: string) => s.replace(/[\\),]/g, "\\$&");
    const filter = tests.map((p) => `(binary_id(=${literal(p[0]!)}) & test(=${literal(nameOfTest(p))}))`).join(" | ");
    return [...head, ...options.flat(), "-E", filter, ...(after.length ? ["--", ...after.flat()] : [])];
  }
  const selector: Selector = { package: [], target: [] };
  const [root] = roots;
  if (root && roots.size === 1) Object.assign(selector, nextest ? nextestSelector(root) : cargoSelector(root));
  // Cargo refuses a feature the selected package lacks: the run's own packages have it.
  if (options.some((o) => FEATURES.test(nameOf(o)))) selector.package = [];
  if (selector.package.length) options = options.filter((o) => !PACKAGES.test(nameOf(o)));
  if (selector.target.length) options = options.filter((o) => !TARGETS.test(nameOf(o)));
  return [
    ...head,
    ...options.flat(),
    ...selector.package,
    ...selector.target,
    "--",
    ...after.flat(),
    ...names,
    "--exact",
  ];
}
