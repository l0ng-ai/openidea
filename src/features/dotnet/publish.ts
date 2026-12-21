/** Folder publishing with `dotnet publish` (#7900): publish profiles and the dialog's options. */
import { create } from "zustand";
import { evaluateProject } from "@/platform/dotnet";
import { call, commands } from "@/platform/ipc";
import { dirname, useProject } from "@/platform/project";
import { contextTarget, useDotnet } from "./store";
import { isDotnetProjectPath, isDotnetSolutionPath } from "./target";

export interface PublishProfile {
  name: string;
  /** `LastUsedBuildConfiguration`: `dotnet publish` ignores it, so it is passed like Visual Studio does. */
  configuration: string;
  framework: string;
  directory: string;
}

export interface PublishSettings {
  /** Profile name, or empty to publish with the options below. */
  profile: string;
  configuration: string;
  framework: string;
  runtime: string;
  selfContained: boolean;
  output: string;
}

/** `null` for a profile that publishes to a server or a container, which is not offered. */
export function parsePublishProfile(name: string, xml: string): PublishProfile | null {
  // An unreadable file stays listed: publishing with it reports MSBuild's own error.
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const value = (tag: string) => doc.getElementsByTagName(tag)[0]?.textContent?.trim() ?? "";
  const method = value("WebPublishMethod") || value("PublishProtocol");
  if (method && method.toLowerCase() !== "filesystem") return null;
  return {
    name,
    configuration: value("LastUsedBuildConfiguration"),
    framework: value("TargetFramework"),
    directory: value("PublishDir") || value("PublishUrl"),
  };
}

export async function publishProfiles(project: string): Promise<{ profiles: PublishProfile[]; hidden: number }> {
  // Where the SDK looks: `My Project` for Visual Basic.
  const folder = /\.vbproj$/i.test(project) ? "My Project" : "Properties";
  const dir = `${dirname(project)}/${folder}/PublishProfiles`;
  const entries = await call(commands.fsReadDir(dir)).catch(() => []);
  const files = entries.filter((e) => /\.pubxml$/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
  const parsed = await Promise.all(
    files.map(async (e) =>
      parsePublishProfile(e.name.replace(/\.pubxml$/i, ""), await call(commands.fsReadText(e.path)).catch(() => "")),
    ),
  );
  const profiles = parsed.filter((p) => p !== null);
  return { profiles, hidden: parsed.length - profiles.length };
}

/** What follows `dotnet publish <project>`. */
export function publishOptions(s: PublishSettings): string[] {
  const common = [
    ...(s.configuration ? ["--configuration", s.configuration] : []),
    ...(s.framework ? ["--framework", s.framework] : []),
  ];
  // MSBuild splits a `-p` value at `;` and decodes `%xx`.
  if (s.profile) return [`-p:PublishProfile=${s.profile.replace(/%/g, "%25").replace(/;/g, "%3B")}`, ...common];
  return [
    ...common,
    // Explicit either way: SDK 7 and older made a runtime-specific publish self-contained.
    ...(s.runtime ? ["--runtime", s.runtime, s.selfContained ? "--self-contained" : "--no-self-contained"] : []),
    ...(s.output.trim() ? ["--output", s.output.trim()] : []),
  ];
}

export interface PublishRequest {
  project: string;
  profiles: PublishProfile[];
  /** Server and container profiles left out. */
  hidden: number;
  frameworks: string[];
  configurations: string[];
}

export const usePublish = create<{ request: PublishRequest | null }>(() => ({ request: null }));
export const closePublish = () => usePublish.setState({ request: null });

/** Opens the Publish dialog for the context's project; a solution stands for the selected one. */
export async function openPublish(arg?: unknown) {
  const root = useProject.getState().project?.root;
  let target = await contextTarget(arg);
  if (target && isDotnetSolutionPath(target)) target = useDotnet.getState().selected;
  if (!target || !isDotnetProjectPath(target)) return;
  const [found, project] = await Promise.all([
    publishProfiles(target),
    // A project that doesn't evaluate still opens: publishing it shows why.
    useDotnet.getState().model.projects.find((p) => p.path === target) ?? evaluateProject(target).catch(() => null),
  ]);
  if (useProject.getState().project?.root !== root) return;
  usePublish.setState({
    request: {
      project: target,
      ...found,
      frameworks: project?.frameworks ?? [],
      configurations: project?.configurations ?? ["Debug", "Release"],
    },
  });
}
