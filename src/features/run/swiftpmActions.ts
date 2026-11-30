import { executeAction, getAction, registerActions } from "@/platform/actions";
import type { RunConfig } from "@/platform/ipc";
import { registerMenuGroup, maybeEditorService, type MenuGroupContext } from "@/workbench/contributions";
import { loadConfigs, startRun } from "./store";

export type SwiftPackageOperation = "resolve" | "update";
const ACTIONS = {
  resolve: { id: "swift.package.resolve", title: "Resolve Swift Packages" },
  update: { id: "swift.package.update", title: "Update Swift Packages" },
} as const;

/** `swift package resolve|update` in the folder of a `Package.swift`. */
export function swiftPackageCommand(operation: SwiftPackageOperation, path: string): RunConfig | null {
  if (!path.endsWith("/Package.swift") || path.includes("\0")) return null;
  return {
    id: `swiftpm:${operation}:${path}`,
    name: `swift package ${operation}`,
    kind: "swiftpm",
    command: "swift",
    args: ["package", operation],
    cwd: path.slice(0, path.lastIndexOf("/")),
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
  };
}

export function swiftPackageMenu(ctx: MenuGroupContext) {
  const path = ctx.paths.length === 1 ? ctx.paths[0]! : "";
  if (!path.endsWith("/Package.swift")) return [];
  return Object.values(ACTIONS).map((a) => ({ kind: "action" as const, action: a.id, arg: { path } }));
}

export function registerSwiftPackageActions(): () => void {
  const actions = registerActions(
    Object.entries(ACTIONS).map(([operation, spec]) => ({
      ...spec,
      category: "Swift",
      when: "projectOpen",
      run: async ({ arg }: { arg?: unknown }) => {
        const path =
          typeof arg === "string"
            ? arg
            : arg && typeof arg === "object" && "path" in arg && typeof arg.path === "string"
              ? arg.path
              : (maybeEditorService()?.activePath() ?? "");
        const config = swiftPackageCommand(operation as SwiftPackageOperation, path);
        if (!config) return;
        await startRun(config, undefined, undefined, {
          onExit: () => {
            // New products in resolved dependencies can change the detected run configurations.
            void loadConfigs();
            if (getAction("libraries.reload")) void executeAction("libraries.reload");
          },
        });
      },
    })),
  );
  const menu = registerMenuGroup({
    id: "swift.packages",
    menus: ["projectView", "editorTab", "editor"],
    items: (_menu, ctx) => swiftPackageMenu(ctx),
  });
  return () => {
    menu();
    actions();
  };
}
