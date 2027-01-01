import { useMemo } from "react";
import { call, commands, type Sdk, type SdkKind } from "@/platform/ipc";
import { usePageContext, useStagedValue } from "../components/context";
import { stage, stagedValue, useSettingsDialog } from "../model/staging";
import { useSdks } from "./api";

export const SDK_TYPES = {
  jdk: { name: "JDK", key: "languages.java.jdk", directory: true, title: "Select Home Directory for JDK" },
  python: { name: "Python", key: "languages.python.interpreter", directory: false, title: "Select Python Interpreter" },
  node: { name: "Node.js", key: "languages.node.interpreter", directory: false, title: "Select Node.js Interpreter" },
  go: { name: "Go", key: "languages.go.goroot", directory: true, title: "Select GOROOT" },
  rust: { name: "Rust", key: "languages.rust.toolchain", directory: true, title: "Select Toolchain bin Directory" },
  php: { name: "PHP", key: "languages.php.interpreter", directory: false, title: "Select PHP Interpreter" },
  ruby: { name: "Ruby", key: "languages.ruby.interpreter", directory: false, title: "Select Ruby Interpreter" },
  maven: { name: "Maven", key: "languages.java.maven.home", directory: true, title: "Select Maven Home Directory" },
  flutter: { name: "Flutter", key: "languages.flutter.sdk", directory: true, title: "Select Flutter SDK Directory" },
  typeScript: {
    name: "TypeScript",
    key: "languages.typescript.version",
    directory: true,
    title: "Select TypeScript lib Directory",
  },
  zig: { name: "Zig", key: "languages.zig.zig", directory: true, title: "Select Zig Directory" },
  xcode: { name: "Xcode", key: "languages.swift.xcode", directory: true, title: "Select Xcode" },
} satisfies Partial<Record<SdkKind, { name: string; key: string; directory: boolean; title: string }>>;

export type ManagedSdk = keyof typeof SDK_TYPES;

const SDK_REGISTRY = "languages.sdks";
const registryKey = (kind: SdkKind) =>
  kind === "jdk"
    ? "languages.java.addedJdks"
    : kind === "python"
      ? "languages.python.interpreters"
      : `${SDK_REGISTRY}.${kind}`;

const hiddenKey = "languages.python.hiddenInterpreters";
const keyOf = (path: string) => (/^[a-z]:[\\/]/i.test(path) ? path.replace(/\\/g, "/").toLowerCase() : path);
export const sameSdkPath = (a: string, b: string) => keyOf(a) === keyOf(b);
const includes = (paths: string[], path: string) => paths.some((p) => sameSdkPath(p, path));

export async function inspectSdk(kind: SdkKind, path: string) {
  return call(kind === "jdk" ? commands.sdkJdkAt(path) : commands.sdkInspect(kind, path));
}

/** Cached probes supply metadata only. The staged global lists own membership, even after Cancel. */
export function useSdkRegistry() {
  const jdks = useStagedValue("global", registryKey("jdk")) as string[] | undefined;
  const python = useStagedValue("global", registryKey("python")) as string[] | undefined;
  const hidden = useStagedValue("global", hiddenKey) as string[] | undefined;
  const others = useStagedValue("global", SDK_REGISTRY) as Record<string, string[]> | undefined;
  const byKind = useSdks((s) => s.byKind);
  const probed = useSdks((s) => s.probed);
  return useMemo(() => {
    const cache = new Map<SdkKind, Sdk[]>();
    const paths = (kind: SdkKind) => (kind === "jdk" ? jdks : kind === "python" ? python : others?.[kind]) ?? [];

    function list(kind: SdkKind) {
      const cached = cache.get(kind);
      if (cached) return cached;
      const registered = paths(kind);
      const entries = new Map<string, Sdk>();
      for (const sdk of byKind[kind] ?? []) {
        if (sdk.source === "added" && !includes(registered, sdk.path)) continue;
        if (kind === "python" && includes(hidden ?? [], sdk.path)) continue;
        entries.set(keyOf(sdk.path), sdk);
      }
      for (const path of registered) {
        if (entries.has(keyOf(path)) || (kind === "python" && includes(hidden ?? [], path))) continue;
        const preview = probed[kind]?.find((sdk) => sameSdkPath(sdk.path, path));
        entries.set(
          keyOf(path),
          preview ?? {
            path,
            name: path,
            source: "added",
            version: null,
            home: null,
            extra: null,
          },
        );
      }
      const values = [...entries.values()];
      cache.set(kind, values);
      return values;
    }
    return { list, added: (kind: SdkKind, path: string) => includes(paths(kind), path) };
  }, [byKind, probed, jdks, python, hidden, others]);
}

export function useSdkUpdate() {
  const { pageId } = usePageContext();
  return (kind: SdkKind, sdk: Sdk | null, previous?: string) => {
    const key = registryKey(kind);
    const state = useSettingsDialog.getState();
    const current = (stagedValue(state, "global", key) as string[] | undefined) ?? [];
    const next = current.filter((p) => !previous || !sameSdkPath(p, previous));
    if (sdk && !includes(next, sdk.path)) next.push(sdk.path);
    stage(pageId, "global", key, next);
    if (kind === "python") {
      const hidden = stagedValue(state, "global", hiddenKey) as string[] | undefined;
      const excluded = (hidden ?? []).filter((p) => !sdk || !sameSdkPath(p, sdk.path));
      if (previous && (!sdk || !sameSdkPath(previous, sdk.path)) && !includes(excluded, previous))
        excluded.push(previous);
      stage(pageId, "global", hiddenKey, excluded);
    }
    if (sdk) {
      useSdks.setState(({ probed }) => ({
        probed: { ...probed, [kind]: [sdk, ...(probed[kind] ?? []).filter((s) => !sameSdkPath(s.path, sdk.path))] },
      }));
    }
  };
}
