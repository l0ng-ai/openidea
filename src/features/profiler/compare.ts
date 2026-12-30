/** Two snapshots side by side: how the self and total weight of every method changed. */
import type { MethodStat, Profile } from "@/platform/ipc";
import { formatWeight } from "./model";

/** What a method took more (positive) or less than in the compared snapshot. */
export interface MethodChange {
  self: number;
  total: number;
}

export interface ComparedMethod extends MethodStat {
  /** `null` when it is not known which method of the compared snapshot this one is. */
  change: MethodChange | null;
  /** Only the compared snapshot has it: `frame` is a frame of that profile, and the weights are 0. */
  gone: boolean;
}

const V8 = ["node --cpu-prof", "V8 CPU profile", "js-debug"];

/** Whether `a` and `b` count the same thing. Sample rates, clocks and method names differ between profilers. */
export function comparable(a: Profile, b: Profile): boolean {
  const sameProfiler = a.profiler === b.profiler || (V8.includes(a.profiler) && V8.includes(b.profiler));
  return sameProfiler && a.mode === b.mode && a.unit === b.unit;
}

/** Profilers that tell the methods of a file apart by name alone; a line of theirs is only the first one sampled. */
const NAME_ONLY = ["async-profiler", "JFR", "memray"];
/** Functions without a name of their own: only the line tells those of one file apart. */
const UNNAMED = /\(anonymous\)|<(?:anonymous|lambda|genexpr|listcomp|setcomp|dictcomp)>/;
/** The part of a JVM or Python name that differs from run to run: `$$Lambda/0x7f01`, `$$Lambda$14/99`, ` at 0x7f01`. */
const RUN_SPECIFIC = /(?<lambda>\$\$Lambda)(?:\$\d+)?(?:[/.]0x[0-9a-f]+|\/\d+)?|(?:[/.]| at )0x[0-9a-f]+/gi;
/** How a cProfile snapshot names a function whose file is not on this machine. */
const LOCATED = /^(.*) \((.+):(\d+)\)$/;

interface Method {
  stat: MethodStat;
  file: string;
  line: number | null;
}

interface Group {
  now: Method[];
  before: Method[];
  /** The name stands for one function of the file, unless several methods have it. */
  named: boolean;
}

/** The methods of both profiles by kind, file and name. The line is left out, as an edit above a method moves it. */
function groupMethods(profile: Profile, base: Profile): Group[] {
  const groups = new Map<string, Group>();
  const nameOnly = NAME_ONLY.includes(profile.profiler);
  const add = (from: Profile, side: "now" | "before") => {
    for (const stat of from.methods) {
      const f = from.frames[stat.frame]!;
      const located = f.file === null ? LOCATED.exec(f.name) : null;
      const file = f.file ?? located?.[2] ?? "";
      const ownName = located?.[1] ?? f.name;
      const name = ownName.replace(RUN_SPECIFIC, "$<lambda>");
      const key = [f.kind, file, name].join("\0");
      let group = groups.get(key);
      if (!group) {
        group = { now: [], before: [], named: name === ownName && (nameOnly || !UNNAMED.test(name)) };
        groups.set(key, group);
      }
      const line = nameOnly ? null : located ? Number(located[3]) - 1 : f.line;
      group[side].push({ stat, file, line });
    }
  };
  add(profile, "now");
  add(base, "before");
  return [...groups.values()];
}

/** Every method has a line, and one that no other has. */
const hasOwnLines = (methods: readonly Method[]) =>
  methods.every((m) => m.line !== null) && new Set(methods.map((m) => m.line)).size === methods.length;

const isSingle = (g: Group) => g.named && g.now.length === 1 && g.before.length === 1;

/**
 * By file, the last line known to be where it was: that of the lowest method, unique by name, which
 * did not move. An edit above it would have moved it. Python's `<module>` is on line 1 whatever happens.
 */
function unmovedLines(groups: readonly Group[], profile: Profile): Map<string, number> {
  const lines = new Map<string, number>();
  for (const g of groups) {
    const { stat, file, line } = g.now[0] ?? {};
    if (!isSingle(g) || !stat || file === undefined || line == null || line !== g.before[0]!.line) continue;
    if (!profile.frames[stat.frame]!.name.startsWith("<module>"))
      lines.set(file, Math.max(lines.get(file) ?? -1, line));
  }
  return lines;
}

/**
 * The methods of `profile` in their order, with the change against `base`, then those only `base` has.
 *
 * A method is matched by its line where the file is known not to have changed above it, or when all
 * methods of that name are on the lines they were on. What is left is matched by name if that is
 * unambiguous; if not, the change is unknown.
 */
export function compareMethods(profile: Profile, base: Profile): ComparedMethod[] {
  const groups = groupMethods(profile, base);
  const unmoved = unmovedLines(groups, profile);
  const changes = new Map<MethodStat, MethodChange | null>();
  const gone: ComparedMethod[] = [];
  const match = ({ stat }: Method, other?: Method) =>
    changes.set(stat, {
      self: (stat.selfWeight ?? 0) - (other?.stat.selfWeight ?? 0),
      total: (stat.total ?? 0) - (other?.stat.total ?? 0),
    });

  const addGone = ({ stat }: Method) => {
    gone.push({
      frame: stat.frame,
      selfWeight: 0,
      total: 0,
      calls: null,
      primitiveCalls: null,
      change: { self: -(stat.selfWeight ?? 0), total: -(stat.total ?? 0) },
      gone: true,
    });
  };

  for (const group of groups) {
    let { now, before } = group;
    if (hasOwnLines(now) && hasOwnLines(before)) {
      const nowLines = new Set(now.map((m) => m.line));
      const beforeByLine = new Map(before.map((m) => [m.line, m]));
      const sameLines = now.length === before.length && now.every((m) => beforeByLine.has(m.line));
      const inPlace = (m: Method) => sameLines || m.line! <= (unmoved.get(m.file) ?? -1);
      for (const m of now) if (inPlace(m)) match(m, beforeByLine.get(m.line));
      for (const m of before) if (inPlace(m) && !nowLines.has(m.line)) addGone(m);
      now = now.filter((m) => !inPlace(m));
      before = before.filter((m) => !inPlace(m));
    }
    if (isSingle(group) && now.length && before.length) match(now[0]!, before[0]);
    else if (!before.length) now.forEach((m) => match(m));
    else if (!now.length) before.forEach(addGone);
    else now.forEach((m) => changes.set(m.stat, null));
  }
  return [
    ...profile.methods.map((m): ComparedMethod => ({ ...m, change: changes.get(m) ?? null, gone: false })),
    ...gone,
  ];
}

/** `rows` by change, largest increase first (`desc`) or largest decrease first; unknown changes come last. */
export function sortByChange(rows: readonly ComparedMethod[], key: keyof MethodChange, desc: boolean) {
  const dir = desc ? -1 : 1;
  return [...rows].sort((a, b) => {
    if (!a.change || !b.change) return (a.change ? 0 : 1) - (b.change ? 0 : 1);
    return dir * (a.change[key] - b.change[key]);
  });
}

/** `+120 ms`, `−1.0 KB`; no sign when the change rounds to nothing. */
export function formatChange(value: number, unit: string): string {
  const text = formatWeight(Math.abs(value), unit);
  if (text === formatWeight(0, unit)) return text;
  return `${value > 0 ? "+" : "−"}${text}`;
}
