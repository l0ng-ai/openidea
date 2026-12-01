import type { CMakeProfile } from "@/bindings";

/** A profile as saved in the settings; `preset` only exists on the profiles made from presets. */
export type CMakeProfileValid = Required<Omit<CMakeProfile, "preset">>;

export interface CMakeValid {
  profiles?: CMakeProfileValid[];
  ignorePresets?: boolean;
  disabledPresets?: string[];
}

export const DEFAULT_CMAKE_PROFILE: CMakeProfileValid = {
  name: "Debug",
  buildType: "Debug",
  generator: "",
  cmakeArgs: [],
  buildDir: "",
  buildArgs: [],
  env: {},
};

export function validateCMake(raw: unknown): CMakeValid {
  const cmake = (raw ?? {}) as { profiles?: unknown; ignorePresets?: unknown; disabledPresets?: unknown };
  const presets: CMakeValid = {};
  if (typeof cmake.ignorePresets === "boolean") presets.ignorePresets = cmake.ignorePresets;
  if (Array.isArray(cmake.disabledPresets)) {
    presets.disabledPresets = cmake.disabledPresets.filter((name): name is string => typeof name === "string");
  }
  const profiles = cmake.profiles;
  if (!Array.isArray(profiles)) return presets;
  const string = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback);
  const args = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((arg): arg is string => typeof arg === "string") : [];
  return {
    ...presets,
    profiles: profiles
      .filter((p) => p && typeof p === "object")
      .map((p) => ({
        name: string(p.name, "Debug"),
        buildType: string(p.buildType, "Debug"),
        generator: string(p.generator),
        cmakeArgs: args(p.cmakeArgs),
        buildDir: string(p.buildDir),
        buildArgs: args(p.buildArgs),
        env: Object.fromEntries(
          Object.entries(p.env && typeof p.env === "object" ? p.env : {}).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
      })),
  };
}
