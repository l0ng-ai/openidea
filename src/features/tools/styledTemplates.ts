/**
 * CSS completion, hover and diagnostics in styled-components / emotion templates (#6900) come
 * from the `@styled/typescript-styled-plugin` tsserver plugin, which vtsls loads where a
 * package.json depends on one of those libraries. Opening a script that imports one offers the
 * install, once per project and session, while vtsls serves scripts (typescript-language-server
 * doesn't load the plugin).
 */
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { maybeEditorService } from "@/workbench/contributions";
import { promptInstall } from "./missing";
import { refreshTools, toolByName, useTools } from "./store";

const TOOL = "typescript-styled-plugin";
const IMPORT = /from\s*["'](styled-components|@emotion\/(styled|react|css))["']/;

/** The script `path` (with `text`) imports styled-components or emotion. */
export function importsStyled(path: string, text: string | null): boolean {
  return /\.[cm]?[jt]sx?$/.test(path) && !!text && IMPORT.test(text);
}

let offered = false;

async function check(path: string | undefined) {
  const project = useProject.getState().project;
  if (offered || !path || !isTauri() || !project?.trusted || !path.startsWith(`${project.root}/`)) return;
  if (!/\.[cm]?[jt]sx?$/.test(path)) return;
  const text = await call(commands.fsReadText(path)).catch(() => null);
  if (offered || !importsStyled(path, text)) return;
  if (!useTools.getState().loaded) await refreshTools();
  if (offered || toolByName("vtsls")?.status === "missing") return;
  offered = true;
  await promptInstall(TOOL, false, new Set(), {
    refactoring: tx`CSS completion and checks in styled-components and emotion templates`,
  });
}

export function installStyledTemplatesHint(): () => void {
  const editor = maybeEditorService();
  void check(editor?.activePath() ?? undefined).catch(() => {});
  const off = editor?.onActiveInputChange?.((input) => void check(input?.path).catch(() => {}));
  const offProject = useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root) offered = false;
  });
  return () => {
    off?.();
    offProject();
  };
}
