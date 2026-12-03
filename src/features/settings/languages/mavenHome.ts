import { call, commands, isTauri } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { usePlatform } from "@/platform/platformInfo";

/**
 * Why `path` is not a Maven home the build can run, or `null` when it is. Mirrors the backend's
 * `maven_command`: the `mvn` executable itself, `<home>/bin/mvn` or `<bin>/mvn`; `~/` is the user's
 * home and a relative path is relative to the project `root`.
 */
export async function mavenHomeProblem(path: string, root?: string | null): Promise<string | null> {
  if (!path || !isTauri()) return null;
  let full = path;
  if (/^~[\\/]/.test(full)) {
    const { homeDir } = await import("@tauri-apps/api/path");
    full = `${await homeDir()}${full.slice(1)}`;
  } else if (root && !/^(?:[\\/]|[A-Za-z]:[\\/])/.test(full)) {
    full = `${root}/${full}`;
  }
  const mvn = usePlatform.getState().os === "windows" ? "mvn.cmd" : "mvn";
  const kind = (p: string) => call(commands.fsEntryKind(p)).catch(() => null);
  const [self, inBin, inDir] = await Promise.all([full, `${full}/bin/${mvn}`, `${full}/${mvn}`].map(kind));
  if (self === "file" || inBin === "file" || inDir === "file") return null;
  return self ? tx("Maven home directory is invalid: its bin folder has no mvn") : tx("The directory does not exist");
}
