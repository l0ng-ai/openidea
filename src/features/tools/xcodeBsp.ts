/**
 * Xcode projects (#6787): sourcekit-lsp reads an `.xcodeproj` / `.xcworkspace` only through a
 * Build Server Protocol config (`buildServer.json`, `.bsp/`). A project root with an Xcode project
 * and no config offers, once per root, to generate one with xcode-build-server or
 * sourcekit-xcode-bsp, whichever is on PATH; the backend then restarts sourcekit-lsp. With
 * neither installed it says how to install one: the IDE does not install them itself.
 */
import { registerActions } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";

const STORE_KEY = "openidea.xcodeBsp.v1";
const hintKey = (root: string) => `xcode-bsp:${root}`;

function hinted(): string[] {
  try {
    const value: unknown = JSON.parse(globalThis.localStorage?.getItem(STORE_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function rememberHint(root: string) {
  try {
    globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify([...hinted(), root]));
  } catch {
    // Storage unavailable: the hint may come back in a later session.
  }
}

async function generate(root: string, tool: string, container: string) {
  const key = hintKey(root);
  notifications().notify({ group: "tools", level: "info", key, title: tx`Running ${tool}…` });
  try {
    await call(commands.xcodeBspGenerate(tool, container));
    notifications().notify({
      group: "tools",
      level: "info",
      key,
      title: "Build server config generated",
      body: tx`sourcekit-lsp now reads the build settings of ${container}.`,
    });
  } catch (e) {
    notifications().notify({
      group: "tools",
      level: "error",
      key,
      title: "Could not generate a build server config",
      body: e instanceof Error ? e.message : String(e),
      actions: [{ label: "Try Again", run: () => void generate(root, tool, container) }],
    });
  }
}

/** Shows the hint for the open project's root; `again`: also when it was shown before. */
export async function checkXcodeBsp(again = false) {
  const project = useProject.getState().project;
  if (!project?.trusted || !isTauri() || (!again && hinted().includes(project.root))) return;
  const setup = await call(commands.xcodeBspSetup());
  if (!setup || useProject.getState().project?.root !== project.root) return;
  rememberHint(project.root);
  const { container, tool } = setup;
  notifications().notify(
    tool
      ? {
          group: "tools",
          level: "info",
          key: hintKey(project.root),
          title: "Xcode project needs a build server config",
          body:
            tool === "xcode-build-server"
              ? tx`Cross-file code insight for ${container} needs buildServer.json. Generate it with xcode-build-server? It reads the log of the last build, so build the scheme in Xcode once first.`
              : tx`Cross-file code insight for ${container} needs buildServer.json. Generate it with ${tool}?`,
          actions: [{ label: "Generate", run: () => void generate(project.root, tool, container) }],
        }
      : {
          group: "tools",
          level: "info",
          key: hintKey(project.root),
          title: "Xcode project needs a build server config",
          body: tx`Cross-file code insight for ${container} needs a Build Server Protocol config. Install xcode-build-server (brew install xcode-build-server) to generate one.`,
          actions: [{ label: "Check Again", run: () => void checkXcodeBsp(true).catch(() => {}) }],
        },
  );
}

export function installXcodeBspHint(): () => void {
  void checkXcodeBsp().catch(() => {});
  const actions = registerActions([
    {
      // Shows the hint again, e.g. after `pod install` added a workspace (run/cocoapodsActions.ts).
      id: "xcode.bsp.check",
      title: "Check Xcode Build Server Config",
      hidden: true,
      run: () => checkXcodeBsp(true),
    },
  ]);
  const off = useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root || s.project?.trusted !== prev.project?.trusted)
      void checkXcodeBsp().catch(() => {});
  });
  return () => {
    off();
    actions();
  };
}
