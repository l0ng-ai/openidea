import { create } from "zustand";
import { dotnet, jsonOutput } from "@/platform/dotnet";
import { dirname, useProject } from "@/platform/project";
import { selectedProject, useDotnet } from "./store";

export interface CentralInfo {
  /** `ManagePackageVersionsCentrally` is on for the project. */
  enabled: boolean;
  /** `CentralPackageTransitivePinningEnabled`: a `PackageVersion` also pins transitive packages. */
  pinning: boolean;
  /** Where each `PackageVersion` is written: the file that defines it (`Directory.Packages.props` or an import). */
  versions: Record<string, { version: string; file: string }>;
  /** `VersionOverride` on a `PackageReference` in the project: the project, not the central file, owns the version. */
  overrides: Record<string, string>;
}
interface State {
  project: string;
  framework: string;
  configuration: string;
  info: CentralInfo | null;
  /** Latest version per package id from `dotnet list package --outdated`; absent when up to date or not checked. */
  latest: Record<string, string>;
  checked: boolean;
  prerelease: boolean;
  busy: boolean;
  error: string;
}
const byId = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const initial: State = {
  project: "",
  framework: "",
  configuration: "",
  info: null,
  latest: byId<string>(),
  checked: false,
  prerelease: false,
  busy: false,
  error: "",
};
export const useCentral = create<State>(() => initial);
type Query = "metadata" | "updates";
const pending = new Map<Query, AbortController>();
export function resetCentral() {
  cancelCentral();
  pending.clear();
  useCentral.setState(initial);
}
export function cancelCentral() {
  for (const controller of pending.values()) controller.abort();
}

interface Item {
  Identity: string;
  Version?: string;
  VersionOverride?: string;
  DefiningProjectFullPath?: string;
}
interface MsbuildJson {
  Properties?: Record<string, string>;
  Items?: { PackageVersion?: Item[]; PackageReference?: Item[] };
}
/** `dotnet msbuild -getProperty -getItem`: the evaluated central state, with the file each version comes from. */
export function parseCentral(data: MsbuildJson): CentralInfo {
  const on = (v?: string) => v?.toLowerCase() === "true";
  const info: CentralInfo = {
    enabled: on(data.Properties?.ManagePackageVersionsCentrally),
    pinning: on(data.Properties?.CentralPackageTransitivePinningEnabled),
    versions: byId<{ version: string; file: string }>(),
    overrides: byId<string>(),
  };
  if (!info.enabled) return info;
  for (const v of data.Items?.PackageVersion ?? [])
    info.versions[v.Identity.toLowerCase()] = { version: v.Version ?? "", file: v.DefiningProjectFullPath ?? "" };
  for (const r of data.Items?.PackageReference ?? [])
    if (r.VersionOverride) info.overrides[r.Identity.toLowerCase()] = r.VersionOverride;
  return info;
}

interface OutdatedJson {
  projects?: Array<{
    frameworks?: Array<{
      topLevelPackages?: Array<{ id: string; latestVersion?: string; resolvedVersion?: string }>;
      transitivePackages?: Array<{ id: string; latestVersion?: string; resolvedVersion?: string }>;
    }>;
  }>;
}
/**
 * The newest `latestVersion` per package across the project's target frameworks. For a package missing
 * from the sources the CLI puts a translated message there, not a version.
 */
export function parseOutdated(data: OutdatedJson): Record<string, string> {
  const latest = byId<string>();
  for (const p of data.projects ?? [])
    for (const f of p.frameworks ?? [])
      for (const pkg of [...(f.topLevelPackages ?? []), ...(f.transitivePackages ?? [])])
        if (
          pkg.latestVersion &&
          /^\d/.test(pkg.latestVersion) &&
          pkg.resolvedVersion &&
          compareVersions(pkg.latestVersion, pkg.resolvedVersion) > 0
        ) {
          const key = pkg.id.toLowerCase();
          if (!latest[key] || compareVersions(pkg.latestVersion, latest[key]) > 0) latest[key] = pkg.latestVersion;
        }
  return latest;
}

/** SemVer precedence: numeric core, then a release outranks its prereleases. */
export function compareVersions(a: string, b: string): number {
  const [coreA = "", preA] = a.split("+")[0]!.split(/-(.*)/s);
  const [coreB = "", preB] = b.split("+")[0]!.split(/-(.*)/s);
  const na = coreA.split(".").map(Number);
  const nb = coreB.split(".").map(Number);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? 0) - (nb[i] ?? 0);
    if (d) return d;
  }
  if (preA === undefined || preB === undefined) return preA === preB ? 0 : preA === undefined ? 1 : -1;
  const ia = preA.toLowerCase().split(".");
  const ib = preB.toLowerCase().split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    const x = ia[i];
    const y = ib[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (nx !== ny) return nx ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

async function run(query: Query, work: (signal: AbortSignal, path: string) => Promise<Partial<State>>) {
  const project = selectedProject();
  if (!project) return;
  const path = project.path;
  const root = useProject.getState().project?.root;
  const { framework, configuration } = useDotnet.getState();
  const contextChanged = () => {
    const current = useDotnet.getState();
    return (
      current.selected !== path ||
      current.framework !== framework ||
      current.configuration !== configuration ||
      useProject.getState().project?.root !== root
    );
  };
  pending.get(query)?.abort();
  const abort = new AbortController();
  pending.set(query, abort);
  const stopIfChanged = () => {
    if (contextChanged()) abort.abort();
  };
  const stopProject = useProject.subscribe(stopIfChanged);
  const stopSelection = useDotnet.subscribe(stopIfChanged);
  const previous = useCentral.getState();
  const sameContext =
    previous.project === path && previous.framework === framework && previous.configuration === configuration;
  useCentral.setState(
    sameContext
      ? { busy: true, error: "" }
      : { ...initial, project: path, framework, configuration, busy: true, prerelease: previous.prerelease },
  );
  try {
    const patch = await work(abort.signal, path);
    if (pending.get(query) === abort && !abort.signal.aborted) useCentral.setState(patch);
  } catch (e) {
    if (pending.get(query) === abort && !abort.signal.aborted) useCentral.setState({ error: String(e) });
  } finally {
    stopProject();
    stopSelection();
    if (pending.get(query) === abort) {
      pending.delete(query);
      useCentral.setState({ busy: pending.size > 0 });
    }
  }
}

export function refreshCentral() {
  const { framework, configuration } = useDotnet.getState();
  return run("metadata", async (signal, path) => {
    const out = await dotnet(
      [
        "msbuild",
        path,
        `-p:Configuration=${configuration}`,
        ...(framework ? [`-p:TargetFramework=${framework}`] : []),
        "-getProperty:ManagePackageVersionsCentrally,CentralPackageTransitivePinningEnabled",
        "-getItem:PackageVersion,PackageReference",
      ],
      dirname(path),
      signal,
    );
    return { info: parseCentral(jsonOutput<MsbuildJson>(out)) };
  });
}
export function checkUpdates() {
  return run("updates", async (signal, path) => {
    const args = ["list", path, "package", "--outdated", "--format", "json"];
    if (useCentral.getState().prerelease) args.push("--include-prerelease");
    const out = await dotnet(args, dirname(path), signal);
    return { latest: parseOutdated(jsonOutput<OutdatedJson>(out)), checked: true };
  });
}
