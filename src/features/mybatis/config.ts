import { javaLanguage } from "@codemirror/lang-java";
import { Channel } from "@tauri-apps/api/core";
import { call, commands, nextRequestId, type SearchEvent } from "@/platform/ipc";

export interface Binding {
  packages: string[];
  locations: string[];
  factory: string;
  path: string;
}

/** Resolve local String constants, including references from the class annotation. */
export function parseConfig(path: string, text: string): Binding[] {
  const tree = javaLanguage.parser.parse(text);
  const constants = new Map<string, string>();
  const scans: string[] = [];
  const resources: string[] = [];
  const raw = (node: { from: number; to: number }) => text.slice(node.from, node.to);
  tree.iterate({
    enter(node) {
      if (node.name === "FieldDeclaration") {
        const decl = node.node.getChild("VariableDeclarator");
        const key = decl?.getChild("Definition");
        const value = decl?.getChild("StringLiteral");
        if (key && value) constants.set(raw(key), raw(value).slice(1, -1));
      } else if (node.name === "Annotation" && /^@(?:[\w.]+\.)?MapperScan\s*\(/.test(raw(node))) {
        const args = node.node.getChild("AnnotationArgumentList");
        if (args) scans.push(raw(args).slice(1, -1));
      } else if (node.name === "MethodInvocation") {
        const method = node.node.getChild("MethodName");
        const args = node.node.getChild("ArgumentList");
        if (method && args && ["getResources", "setMapperLocations"].includes(raw(method)))
          resources.push(raw(args).slice(1, -1));
      }
    },
  });
  const resolve = (expr: string) => {
    const trimmed = expr.trim();
    return /^"[^"]*"$/.test(trimmed) ? trimmed.slice(1, -1) : (constants.get(trimmed.split(".").at(-1)!) ?? "");
  };
  const locations = [
    ...new Set(
      resources
        .map(resolve)
        .filter((x) => /\.xml$/i.test(x))
        .map((x) => x.replace(/^(?:classpath\*?:)?\/*/, "")),
    ),
  ];
  return scans.flatMap((scan) => {
    const packages =
      /(?:^|,)\s*(?:basePackages|value)\s*=\s*(\{[^}]*\}|[^,]+)/.exec(scan)?.[1] ?? (!scan.includes("=") ? scan : "");
    const names = packages
      .replace(/[{}]/g, "")
      .split(",")
      .map(resolve)
      .filter((p) => /^[\w$.]+$/.test(p));
    const factory = resolve(/sqlSessionFactoryRef\s*=\s*([^,]+)/.exec(scan)?.[1] ?? "");
    return names.length ? [{ path, packages: names, locations, factory }] : [];
  });
}

export function forNamespace(bindings: Binding[], namespace: string) {
  const pkg = namespace.slice(0, namespace.lastIndexOf("."));
  return bindings.filter((b) => b.packages.some((p) => pkg === p || pkg.startsWith(p + ".")));
}

export function matchesLocation(path: string, pattern: string) {
  const file = path.replaceAll("\\", "/");
  const resource = file.split(/\/src\/[^/]+\/(?:resources|java)\//).at(-1)!;
  const parts = pattern.split("/").map((s, i, all) => {
    if (s === "**") return i === all.length - 1 ? ".*" : "(?:[^/]+/)*";
    return (
      s
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replaceAll("*", "[^/]*")
        .replaceAll("?", "[^/]") + (i === all.length - 1 ? "" : "/")
    );
  });
  return new RegExp((resource === file ? "(?:^|/)" : "^") + parts.join("") + "$").test(resource);
}

export function searchFiles(pattern: string, mask: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const paths: string[] = [];
    const channel = new Channel<SearchEvent>();
    channel.onmessage = (event) => {
      if (event.type === "file") paths.push(event.file.path);
      else resolve(paths);
    };
    void call(
      commands.searchStart(
        nextRequestId(),
        {
          pattern,
          isRegex: false,
          caseSensitive: true,
          wholeWord: false,
          include: [mask],
          exclude: [],
          scope: { kind: "project" },
          maxMatches: 150,
          skipLargeFiles: true,
        },
        channel,
      ),
    ).then(() => setTimeout(() => resolve(paths), 1000), reject);
  });
}

let pending: Promise<Binding[]> | undefined;
export function invalidateBindings() {
  pending = undefined;
}
export function loadBindings() {
  if (pending) return pending;
  const load = async () => {
    const paths = [...new Set(await searchFiles("@MapperScan", "*.java"))];
    const texts = paths.length ? await call(commands.fsReadTexts(paths)) : [];
    return paths.flatMap((p, i) => (texts[i] ? parseConfig(p, texts[i]!) : []));
  };
  const task: Promise<Binding[]> = load().catch(() => {
    if (pending === task) pending = undefined;
    return [];
  });
  pending = task;
  return task;
}
