/**
 * clangd reads the active CMake profile's `compile_commands.json`: the backend passes its build
 * directory when clangd starts (`--compile-commands-dir`, once that directory is configured).
 * Choosing another profile, or a first successful configure of the active one, restarts this
 * project's clangd so that it reads the right database.
 */
import { call, commands, onIdeEvent, type RunConfig } from "@/platform/ipc";
import { useRun } from "./store";

const isConfigure = (c: RunConfig) => c.kind === "cmake" && ["-S", "--preset"].includes(c.args[0] ?? "");

/** The active profile's build directory: its configure configuration's (`cmakeProfile` marks a profile's). */
export function activeCMakeBuildDir(configs: readonly RunConfig[]): string | null {
  return configs.find((c) => isConfigure(c) && c.params?.cmakeProfile)?.params?.buildDir ?? null;
}

async function restartClangd() {
  const servers = await call(commands.lspServers()).catch(() => []);
  await Promise.all(
    servers.filter((s) => s.name === "clangd").map((s) => call(commands.lspRestart(s.id)).catch(() => {})),
  );
}

export function syncClangdDatabase(restart: () => Promise<unknown> = restartClangd): () => void {
  let active = activeCMakeBuildDir(useRun.getState().configs);
  const offConfigs = useRun.subscribe((s, prev) => {
    if (s.configs === prev.configs) return;
    const now = activeCMakeBuildDir(s.configs);
    if (now === active) return;
    // The first load names the directory clangd already started with: only a switch restarts it.
    const switched = active !== null && now !== null;
    active = now;
    if (switched) void restart();
  });
  const offExit = onIdeEvent("runExited", (e) => {
    if (e.code !== 0) return;
    const config = useRun.getState().sessions.find((s) => s.runId === e.run)?.config;
    // The directory had never been configured: clangd started without its database.
    if (config && isConfigure(config) && config.params?.cmakeProfile && config.params.cmakeNeedsConfigure === "true")
      void restart();
  });
  return () => {
    offConfigs();
    offExit();
  };
}
