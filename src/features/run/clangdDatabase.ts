/**
 * clangd reads the active CMake profile's `compile_commands.json`: the backend passes its build
 * directory when clangd starts (`--compile-commands-dir`, once that directory is configured).
 * Choosing another profile, or a first successful configure of the active one, restarts this
 * project's clangd so that it reads the right database.
 */
import { call, commands, type RunConfig } from "@/platform/ipc";
import { NEEDS_CONFIGURE } from "./cmake";
import { useRun } from "./store";

const isConfigure = (c: RunConfig) => c.kind === "cmake" && ["-S", "--preset"].includes(c.args[0] ?? "");

/** The active profile's configure configuration (`cmakeProfile` marks a profile's). */
const activeConfigure = (configs: readonly RunConfig[]) =>
  configs.find((c) => isConfigure(c) && c.params?.cmakeProfile);

/** The active profile's build directory: its configure configuration's. */
export function activeCMakeBuildDir(configs: readonly RunConfig[]): string | null {
  return activeConfigure(configs)?.params?.buildDir ?? null;
}

const needsConfigure = (configs: readonly RunConfig[]) =>
  activeConfigure(configs)?.params?.[NEEDS_CONFIGURE] === "true";

async function restartClangd() {
  const servers = await call(commands.lspServers()).catch(() => []);
  await Promise.all(
    servers.filter((s) => s.name === "clangd").map((s) => call(commands.lspRestart(s.id)).catch(() => {})),
  );
}

export function syncClangdDatabase(restart: () => Promise<unknown> = restartClangd): () => void {
  let active = activeCMakeBuildDir(useRun.getState().configs);
  let unconfigured = needsConfigure(useRun.getState().configs);
  return useRun.subscribe((s, prev) => {
    if (s.configs === prev.configs) return;
    const now = activeCMakeBuildDir(s.configs);
    const needs = needsConfigure(s.configs);
    // The first load names the directory clangd already started with: only a switch restarts it.
    const switched = active !== null && now !== null && now !== active;
    // The directory had never been configured, so clangd started without its database. The
    // configure runs as a build task, not a run session: the configurations reload without the mark.
    const configured = now !== null && now === active && unconfigured && !needs;
    active = now;
    unconfigured = needs;
    if (switched || configured) void restart();
  });
}
