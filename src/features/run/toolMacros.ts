import { activeEditor } from "@/editor/api";
import { readClipboardPlainText } from "@/platform/clipboard";
import { open } from "@/platform/dialog";
import { editorPrefs } from "@/platform/editorSettings";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { resolveJavaLaunch } from "@/platform/javaLaunch";
import { projectFolder, samePath, useProject } from "@/platform/project";
import { currentRoots } from "@/platform/projectRoots";
import { hostOs, isRemoteWindow } from "@/platform/remote";
import { EXTERNAL_TOOL_MACROS } from "@/platform/workflowSettings";
import { maybeEditorService } from "@/workbench/contributions";
import { promptValue } from "./dialogs";
import type { MacroContext } from "./externalTools";

export const MACRO_RE =
  /\$((?:Prompt|Password):[^$\n]*|(?:UnixSeparators|FileDirPathFromParent|FileParentDir)\([^()\n]*\)|[A-Za-z_][A-Za-z_0-9]*)\$/g;
const known = new Set(EXTERNAL_TOOL_MACROS.map((m) => m.name.slice(1, -1).split("(")[0]));
const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
const leaf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const within = (path: string, root: string) => {
  const folder = root.replace(/\/$/, "") + "/";
  return samePath((path + "/").slice(0, folder.length), folder);
};
/** `path` from `root`; a path outside it stays absolute. */
const relative = (path: string, root: string) =>
  within(path, root) ? path.slice(root.length).replace(/^\//, "") : path;
const join = (root: string, path: string) => (path ? root.replace(/\/$/, "") + "/" + path : root);

async function fileEncoding(file: string, root: string, isDir: boolean) {
  if (!isDir) {
    const openEncoding = maybeEditorService()?.openEncoding?.(file);
    if (openEncoding) return openEncoding.toUpperCase();
    const { data } = await call(commands.fsReadRange(file, 0, 3));
    const bytes = atob(data);
    if (bytes.startsWith("\xff\xfe")) return "UTF-16LE";
    if (bytes.startsWith("\xfe\xff")) return "UTF-16BE";
    if (bytes.startsWith("\xef\xbb\xbf")) return "UTF-8";
  }
  const prefs = editorPrefs().encodings;
  const mapped = Object.keys(prefs.mappings)
    .filter((path) => within(file, join(root, path)))
    .sort((a, b) => b.length - a.length)[0];
  return (
    (mapped && prefs.mappings[mapped]) ||
    (file.endsWith(".properties") ? prefs.properties : prefs.project) ||
    prefs.global
  ).toUpperCase();
}

async function moduleFile(startDir: string, root: string, detected: string[]) {
  const markers = [
    "pom.xml",
    "build.gradle.kts",
    "build.gradle",
    "build.sbt",
    "Cargo.toml",
    "package.json",
    "go.mod",
    "pyproject.toml",
  ];
  const paths: string[] = [];
  if (within(startDir, root)) {
    for (let dir = startDir; within(dir, root); dir = parent(dir)) {
      const match = detected.find((p) => parent(p) === dir);
      if (match) {
        if (!paths.length) return match;
        paths.push(match);
        break;
      }
      for (const marker of markers) paths.push(join(dir, marker));
      if (dir === root || dir === "/") break;
    }
  }
  if (!paths.length) return "";
  const files = await call(commands.fsReadTexts(paths));
  return paths.find((_, i) => files[i] != null) ?? "";
}

export async function resolveToolMacros(ctx: MacroContext, fields: string[], title: string) {
  const keys = [...new Set(fields.flatMap((t) => Array.from(t.matchAll(MACRO_RE), (m) => m[1]!)))];
  for (const key of [...keys])
    if (key.startsWith("UnixSeparators(")) {
      for (const match of key.matchAll(MACRO_RE)) if (!keys.includes(match[1]!)) keys.push(match[1]!);
    }
  const names = new Set(keys.map((k) => k.split(/[:(]/)[0]!));
  const uses = (...args: string[]) => args.some((n) => names.has(n));
  const values: Record<string, string> = Object.create(null);
  ctx.values = values;
  const unavailable = (name: string): never => {
    throw new Error(tx("Unavailable") + " · $" + name + "$");
  };
  for (const name of names) if (!known.has(name)) unavailable(name);
  for (const key of keys) if (key === "UnixSeparators" || key === "FileDirPathFromParent") unavailable(key);
  const file = ctx.filePath ?? "";
  const dir = file && !ctx.fileIsDir ? parent(file) : file;
  const project = useProject.getState().project;
  const root = projectFolder(project, file)?.root ?? ctx.projectRoot;
  const os = hostOs();
  const sep = os === "windows" ? ";" : ":";
  const remote = isRemoteWindow();
  Object.assign(values, {
    WORKSPACE_DIR: ctx.projectRoot,
    PROJECT_DIR: root,
    FILE: file,
    FileDirName: leaf(dir),
    FileParentDir: parent(dir),
    FileNameWithoutAllExtensions: leaf(file).split(".")[0] ?? "",
    OSName: os === "macos" ? "mac" : os,
    IsMake: "false",
    FileRelativeDir: relative(dir, root),
  });
  if (uses("RemoteProjectFileDir")) values.RemoteProjectFileDir = remote ? root : unavailable("RemoteProjectFileDir");
  if (uses("USER_HOME", "TempDir")) {
    if (remote) unavailable(uses("USER_HOME") ? "USER_HOME" : "TempDir");
    const paths = await import("@tauri-apps/api/path");
    if (uses("USER_HOME")) values.USER_HOME = await paths.homeDir();
    if (uses("TempDir")) values.TempDir = await paths.tempDir();
  }
  if (uses("FileEncoding")) values.FileEncoding = await fileEncoding(file, ctx.projectRoot, !!ctx.fileIsDir);
  if (uses("FileFQPackage", "FilePackage", "FileClass")) {
    const ed = activeEditor();
    // A folder has no source text: empty package, no class.
    const source = ctx.fileIsDir
      ? ""
      : ed?.ctx.path === file
        ? ed.view.state.doc.toString()
        : await call(commands.fsReadText(file));
    const code = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, " ");
    const pkg = /^\s*package\s+([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*)/mu.exec(code)?.[1] ?? "";
    values.FileFQPackage = pkg;
    values.FilePackage = pkg.split(".").at(-1) ?? "";
    const classes = Array.from(
      code.matchAll(/(?:^|\s)(?:class|object|interface|enum|record|trait)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu),
      (m) => m[1],
    );
    const stem = leaf(file).replace(/\.[^.]+$/, "");
    const cls = classes.find((c) => c === stem) ?? classes[0];
    if (uses("FileClass")) values.FileClass = cls ? [pkg, cls].filter(Boolean).join(".") : unavailable("FileClass");
  }
  if (
    uses(
      "ModuleFileDir",
      "MODULE_DIR",
      "MODULE_WORKING_DIR",
      "ModuleFilePath",
      "ModuleName",
      "AffectedModuleNames",
      "ContentRoot",
      "FilePathRelativeToProjectRoot",
      "ModuleSourcePath",
      "Sourcepath",
      "SourcepathEntry",
      "Projectpath",
      "FilePathRelativeToSourcepath",
      "FileDirRelativeToSourcepath",
      "Classpath",
      "ClasspathEntry",
      "JDKPath",
      "ModuleSdkPath",
      "OutputPath",
      "JavaDocPath",
    )
  ) {
    const roots = currentRoots();
    const marker = await moduleFile(
      dir || root,
      root,
      roots.flatMap((r) => (r.detectedFrom ? [join(ctx.projectRoot, r.detectedFrom)] : [])),
    );
    const mod = marker ? parent(marker) : root;
    const moduleName = mod === ctx.projectRoot ? ctx.projectName : leaf(mod);
    Object.assign(values, {
      ModuleFileDir: mod,
      MODULE_DIR: mod,
      MODULE_WORKING_DIR: mod,
      ContentRoot: mod,
      ModuleName: moduleName,
      AffectedModuleNames: moduleName,
      ModuleFilePath: marker,
      FilePathRelativeToProjectRoot: relative(file, mod),
    });
    if (!marker && uses("ModuleFilePath")) unavailable("ModuleFilePath");
    const sources = roots
      .filter((r) => r.kind === "source" || r.kind === "test")
      .map((r) => join(ctx.projectRoot, r.path));
    const conventional = /^(.*\/src\/(?:main|test)\/(?:java|scala|kotlin|groovy))\//.exec(file + "/")?.[1];
    if (conventional && !sources.includes(conventional)) sources.push(conventional);
    const entry = sources.filter((s) => within(file, s)).sort((a, b) => b.length - a.length)[0];
    const all = sources.join(sep);
    Object.assign(values, {
      Sourcepath: all,
      Projectpath: all,
      ModuleSourcePath: sources.filter((s) => within(s, mod)).join(sep),
    });
    if (entry)
      Object.assign(values, {
        SourcepathEntry: entry,
        FilePathRelativeToSourcepath: relative(file, entry),
        FileDirRelativeToSourcepath: relative(dir, entry),
      });
    const maven = marker.endsWith("/pom.xml");
    const gradle = /\/build\.gradle(?:\.kts)?$/.test(marker);
    if (maven || gradle) values.JavaDocPath = join(mod, maven ? "target/site/apidocs" : "build/docs/javadoc");
    if (uses("Classpath", "ClasspathEntry", "JDKPath", "ModuleSdkPath", "OutputPath")) {
      const test = file.includes("/src/test/");
      const info = await resolveJavaLaunch(mod, test, "noBuild", nextRequestId());
      const output =
        info.outputDirs[0] ??
        info.classPaths.find((p) => within(p, mod) && !p.endsWith(".jar")) ??
        (maven ? join(mod, test ? "target/test-classes" : "target/classes") : "");
      Object.assign(values, {
        Classpath: info.classPaths.join(info.pathListSeparator),
        ClasspathEntry: output,
        OutputPath: output,
        JDKPath: info.javaHome ?? "",
        ModuleSdkPath: info.javaHome ?? "",
      });
    }
    for (const key of [
      "Sourcepath",
      "Projectpath",
      "ModuleSourcePath",
      "SourcepathEntry",
      "FilePathRelativeToSourcepath",
      "FileDirRelativeToSourcepath",
      "JavaDocPath",
      "Classpath",
      "ClasspathEntry",
      "OutputPath",
      "JDKPath",
      "ModuleSdkPath",
    ])
      if (uses(key) && !values[key] && !(key === "FileDirRelativeToSourcepath" && entry)) unavailable(key);
  }
  if (uses("ClipboardContent")) values.ClipboardContent = await readClipboardPlainText();
  for (const key of keys) {
    if (key.startsWith("FileDirPathFromParent(") || key.startsWith("FileParentDir(")) {
      const ancestor = key
        .slice(key.indexOf("(") + 1, -1)
        .replaceAll("\\", "/")
        .replace(/\/$/, "");
      const index = ("/" + dir + "/").lastIndexOf("/" + ancestor + "/");
      if (index < 0) unavailable(key);
      values[key] = key.startsWith("FileParentDir(")
        ? parent(dir.slice(0, index + ancestor.length))
        : dir.slice(index + ancestor.length + 1);
    }
    if (key === "FilePrompt") {
      // oxlint-disable-next-line no-await-in-loop -- show one dialog at a time
      const choice = await open({ multiple: false, directory: false });
      if (!choice) return false;
      values[key] = choice;
    }
    const [kind, label, ...initial] = key.split(":");
    if (kind === "Prompt" || kind === "Password") {
      // oxlint-disable-next-line no-await-in-loop -- show one dialog at a time
      const value = await promptValue(label || title, kind === "Prompt" ? initial.join(":") : "", kind === "Password");
      if (value === null) return false;
      values[key] = value;
    }
  }
  return true;
}
