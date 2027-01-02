/** Pure parsers for the module name of a dependency JAR (JPMS §4.4.11, §7.7.1). */

const MODULE_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

/**
 * The module name declared by a `module-info.class`: its `Module` attribute points at the
 * `CONSTANT_Module` entry, one of several (the required modules have theirs). Null for other class
 * files or truncated bytes.
 */
export function moduleNameFromClass(bytes: Uint8Array): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u1 = () => (at < bytes.length ? bytes[at++]! : NaN);
  const u2 = () => {
    const value = at + 2 <= bytes.length ? view.getUint16(at) : NaN;
    at += 2;
    return value;
  };
  const u4 = () => {
    const value = at + 4 <= bytes.length ? view.getUint32(at) : NaN;
    at += 4;
    return value;
  };
  if (u4() !== 0xcafebabe) return null;
  u2(); // minor_version
  u2(); // major_version
  const count = u2();
  if (!Number.isFinite(count) || count < 1) return null;
  const utf8: (string | null)[] = new Array(count).fill(null);
  const modules = new Map<number, number>();
  for (let i = 1; i < count; i++) {
    const tag = u1();
    if (!Number.isFinite(tag)) return null;
    switch (tag) {
      case 1: {
        const len = u2();
        if (!Number.isFinite(len) || at + len > bytes.length) return null;
        utf8[i] = new TextDecoder().decode(bytes.subarray(at, at + len));
        at += len;
        break;
      }
      case 3:
      case 4:
        at += 4;
        break;
      case 5:
      case 6:
        at += 8;
        i++; // Long / Double take two constant pool slots
        break;
      case 7:
      case 8:
      case 16:
      case 20:
        u2();
        break;
      case 19: {
        modules.set(i, u2());
        break;
      }
      case 9:
      case 10:
      case 11:
      case 12:
      case 17:
      case 18:
        at += 4;
        break;
      case 15:
        at += 3;
        break;
      default:
        return null;
    }
  }
  at += 6; // access_flags, this_class, super_class
  // A module descriptor has no interfaces, fields or methods.
  if (u2() !== 0 || u2() !== 0 || u2() !== 0) return null;
  for (let left = u2(); left > 0; left--) {
    const attribute = utf8[u2()];
    const length = u4();
    if (attribute === "Module") {
      const name = utf8[modules.get(u2()) ?? 0];
      return name && MODULE_NAME.test(name) ? name : null;
    }
    at += length;
  }
  return null;
}

/** The `Automatic-Module-Name` header of a JAR manifest, with its 0-based line for navigation. */
export function automaticModuleNameFromManifest(manifest: string): { name: string; line: number } | null {
  const lines = manifest.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^Automatic-Module-Name:\s*(.+?)\s*$/i.exec(lines[i]!);
    if (!m) continue;
    const line = i;
    let name = m[1]!;
    while (i + 1 < lines.length && lines[i + 1]!.startsWith(" ")) name += lines[++i]!.trim();
    return MODULE_NAME.test(name) ? { name, line } : null;
  }
  return null;
}

/** Feature version of a JDK release string (`17.0.9+9`, `temurin-21`, `1.8.0_392` → 8). */
export function javaMajorFromVersion(text: string): number | null {
  const m = /(?:^|[^\d])(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return null;
  const major = Number(m[1]);
  return major === 1 && m[2] ? Number(m[2]) : major;
}

/** Whether a JAR manifest declares it as a multi-release JAR (JEP 238). */
export function isMultiReleaseManifest(manifest: string): boolean {
  return manifest
    .replace(/\r\n/g, "\n")
    .split("\n")
    .some((line) => /^Multi-Release:\s*true\s*$/i.test(line));
}

/**
 * The automatic module name JPMS derives from a JAR file name: strip the version suffix and
 * replace non-alphanumeric characters with dots (`demo-core-1.0.jar` → `demo.core`).
 */
export function automaticModuleNameFromJarName(jarPath: string): string | null {
  const file = jarPath.replace(/\\/g, "/").split("/").pop() ?? "";
  const stem = file.replace(/\.jar$/i, "").replace(/-\d+(?:\..*)?$/, "");
  const name = stem.replace(/[^A-Za-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "");
  return MODULE_NAME.test(name) ? name : null;
}
