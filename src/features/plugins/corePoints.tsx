/**
 * Editor-free first-party plugin UI points (commands, themes, icon themes,
 * secrets, endpoints), shared by the workbench and the Settings window without
 * pulling in CodeMirror-backed plugin editors.
 */
import {
  projectViewSelection,
  registerEndpointProvider,
  registerSearchCategory,
  useSettingsPages,
  type EndpointEntry,
} from "@/workbench/contributions";
import type { PluginInfo, ThemeDef } from "@/bindings";
import { pluginIconName } from "./pluginIcon";
import { type ActionContext, executeAction, registerAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { addContributedScheme, addContributedTheme, pluginSchemeRef, pluginThemeRef } from "@/platform/themes";
import { isEditorPalette } from "@/platform/colorScheme";
import { currentThemeChoice, setTheme, useThemeOverride } from "@/workbench/theme";
import { isGitActionArgument } from "@/workbench/gitActions";
import { useProject } from "@/platform/project";
import { Badge, Button, Kbd, T } from "@/ui";
import { addIconTheme, iconThemeKey, selectIconTheme, useSelectedIconTheme } from "./iconThemes";
import { defineUiPoint, type UiItem } from "./projection";
import { projectMergeEditor, type MergeEditorDecl } from "./mergeEditors";
import { SecretGroupDetails, SecretsDetails, type SecretDecl, type SecretGroupDecl } from "./secrets";
import { pluginSettingsPageId } from "./settings";
import { pluginsBackend } from "./backend";
import { isLive, runPluginCommand, usePlugins } from "./store";
import { focusedViewItem } from "./views/focusedItem";
import styles from "./PluginsPage.module.css";

/** Only commands contributed to the Project view accept its resource selection. */
function projectCommandArg(pluginId: string, command: string) {
  const acceptsPaths = usePlugins.getState().ui.some((item) => {
    if (item.pluginId !== pluginId || item.point !== "menus") return false;
    const menu = item.decl as { menu: string; command: string; projectViewContext?: boolean };
    return menu.menu === "projectView.context" && menu.command === command && !menu.projectViewContext;
  });
  if (!acceptsPaths) return;
  const paths = projectViewSelection();
  return { path: paths[0], paths };
}

/** Unpacks an action argument: a bare path, or a menu's `{ path, paths }`. */
export function commandArgs(arg: unknown): [string | null, string[]] {
  if (typeof arg === "string") return [arg, []];
  const { path, paths, line, column, projectView } = (arg ?? {}) as {
    path?: unknown;
    paths?: unknown;
    line?: unknown;
    column?: unknown;
    projectView?: unknown;
  };
  if (!Array.isArray(paths)) return [null, []];
  const selected = paths.filter((p): p is string => typeof p === "string");
  if (projectView && typeof projectView === "object") return [JSON.stringify(projectView), selected];
  if (typeof path !== "string") return [null, []];
  if (typeof line === "number" && typeof column === "number") return [JSON.stringify({ path, line, column }), selected];
  return [path, selected];
}

export const pluginActionId = (pluginId: string, commandId: string) => `plugin.${pluginId}.${commandId}`;

interface CommandDecl {
  id: string;
  title: string;
  icon?: string | null;
  category?: string | null;
  when?: string | null;
  hidden?: boolean;
}

function CommandsDetails({ plugin, items }: { plugin: PluginInfo; items: UiItem<CommandDecl>[] }) {
  const runnable = plugin.status === "active" || plugin.status === "inactive";
  return (
    <ul className={styles.items}>
      {items.map(({ decl: c }) => {
        const actionId = pluginActionId(plugin.id, c.id);
        return (
          <li key={c.id} className={styles.item}>
            <span className={styles.itemMain}>{c.title}</span>
            {c.hidden && (
              <span title={tx("Not listed in Search Everywhere or the Keymap")}>
                <Badge>
                  <T>Hidden</T>
                </Badge>
              </span>
            )}
            <Kbd action={actionId} />
            <span className={styles.mono} title={tx("Action id (bind it in Keymap)")}>
              {actionId}
            </span>
            <Button
              size="small"
              variant="ghost"
              icon="run"
              disabled={!runnable}
              onClick={() => void runPluginCommand(plugin.id, c.id)}
              aria-label={tx`Run ${c.title}`}
            >
              <T>Run</T>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

function ThemesDetails({ plugin, items }: { plugin: PluginInfo; items: UiItem<ThemeDef>[] }) {
  // The selection is the Appearance setting; these buttons write it as the theme pickers do.
  useProject((s) => s.settings?.appearance);
  useThemeOverride((s) => s.theme);
  const selected = currentThemeChoice();
  const live = isLive(plugin.status);
  return (
    <ul className={styles.items}>
      {items.map(({ decl: t }) => {
        const isActive = selected === pluginThemeRef(plugin.id, t.id);
        return (
          <li key={t.id} className={styles.item}>
            <span className={styles.itemMain}>{t.name}</span>
            <span className={styles.muted}>{t.kind === "dark" ? tx("Dark") : tx("Light")}</span>
            {isActive ? (
              <Button
                size="small"
                variant="secondary"
                onClick={() => void setTheme(t.kind === "light" ? "light" : "dark")}
              >
                <T>Use Default Theme</T>
              </Button>
            ) : (
              <Button
                size="small"
                variant="ghost"
                disabled={!live}
                onClick={() => void setTheme(pluginThemeRef(plugin.id, t.id))}
                aria-label={tx`Apply theme ${t.name}`}
              >
                <T>Apply</T>
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

interface IconThemeDecl {
  id: string;
  label: string;
  icons: number;
}

const iconThemeSettingsPage = (pluginId: string, themeId: string) =>
  `${pluginSettingsPageId(pluginId)}.${themeId.replace(/\./g, "-")}`;

export function IconThemesDetails({ plugin, items }: { plugin: PluginInfo; items: UiItem<IconThemeDecl>[] }) {
  const selected = useSelectedIconTheme();
  // Theme pages register once the theme's details load, so the link follows the registry.
  const pages = useSettingsPages((s) => s.pages);
  return (
    <ul className={styles.items}>
      {items.map(({ decl: t }) => {
        const key = iconThemeKey(plugin.id, t.id);
        const settingsPage = iconThemeSettingsPage(plugin.id, t.id);
        return (
          <li key={t.id} className={styles.item}>
            <span className={styles.itemMain}>{t.label}</span>
            <span className={styles.muted}>{tx`${t.icons} icons`}</span>
            {pages.has(settingsPage) && (
              <Button
                size="small"
                variant="ghost"
                onClick={() => void executeAction("file.settings", settingsPage)}
                aria-label={tx`Settings for icon theme ${t.label}`}
              >
                <T>Settings…</T>
              </Button>
            )}
            {selected === key ? (
              <Button size="small" variant="secondary" onClick={() => void selectIconTheme(null)}>
                <T>Use Default Icons</T>
              </Button>
            ) : (
              <Button
                size="small"
                variant="ghost"
                onClick={() => void selectIconTheme(key)}
                aria-label={tx`Apply icon theme ${t.label}`}
              >
                <T>Apply</T>
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const endpointPlugins = new Map<string, { declarations: number; dispose: () => void }>();

/** One endpoint provider per plugin, however many `[[contributes.endpoints]]` it declares. */
function providePluginEndpoints(pluginId: string): () => void {
  let entry = endpointPlugins.get(pluginId);
  if (!entry) {
    const dispose = registerEndpointProvider({
      id: `plugin:${pluginId}`,
      endpoints: async (root): Promise<EndpointEntry[]> =>
        (await pluginsBackend().endpoints(pluginId)).map((e) => ({
          method: e.method ?? "*",
          url: e.path,
          framework: e.framework,
          handler: e.handler ?? undefined,
          controller: e.framework,
          methodName: e.handler ?? "",
          pluginId,
          path: e.location.path,
          rel: e.location.path.startsWith(`${root}/`) ? e.location.path.slice(root.length + 1) : e.location.path,
          line: e.location.range.start.line,
          col: e.location.range.start.col,
        })),
    });
    entry = { declarations: 0, dispose };
    endpointPlugins.set(pluginId, entry);
  }
  const held = entry;
  held.declarations++;
  return () => {
    if (--held.declarations > 0) return;
    held.dispose();
    endpointPlugins.delete(pluginId);
  };
}

/** Registers the editor-free UI points (commands, themes, icon themes, secrets, endpoints, search categories, merge editors). */
export function defineCoreUiPoints(): () => void {
  const disposers = [
    // Read by the backend (or straight from the store) only: defined so their items aren't reported as unknown.
    defineUiPoint("mcpTools", {}),
    defineUiPoint("serverCommands", {}),
    defineUiPoint("runConfigurations", {}),
    defineUiPoint("locales", {}),
    // In both windows: the Settings window lists them as choices of `vcs.mergeEditor`.
    defineUiPoint<MergeEditorDecl>("mergeEditor", { title: "Merge Editors", project: projectMergeEditor }),
    defineUiPoint<{ id: string; title: string }>("searchCategories", {
      project: ({ pluginId, decl }) => {
        let active = true;
        const command = (id: string) =>
          usePlugins.getState().ui.find((c) => c.pluginId === pluginId && c.point === "commands" && c.key === id)
            ?.decl as CommandDecl | undefined;
        const dispose = registerSearchCategory({
          id: `plugin:${pluginId}:${decl.id}`,
          title: decl.title,
          search: (request, query, limit) => pluginsBackend().search(pluginId, decl.id, query, limit, request),
          command: (id) => {
            const c = command(id);
            if (!active || !c) return undefined;
            return {
              id: pluginActionId(pluginId, id),
              title: c.title,
              when: c.when ?? undefined,
              run: async ({ arg }) => {
                if (active && command(id))
                  await runPluginCommand(pluginId, id, typeof arg === "string" ? arg : null, []);
              },
            };
          },
        });
        return () => {
          active = false;
          dispose();
        };
      },
    }),
    defineUiPoint("endpoints", { project: ({ pluginId }) => providePluginEndpoints(pluginId) }),
    defineUiPoint<CommandDecl>("commands", {
      title: "Commands",
      project: ({ pluginId, decl }, { plugin }) => {
        let disposed = false;
        const action = {
          id: pluginActionId(pluginId, decl.id),
          title: decl.title,
          category: decl.category ?? plugin.name,
          icon:
            decl.icon && !decl.icon.endsWith(".svg")
              ? decl.icon
              : plugin.icon
                ? pluginIconName(pluginId, plugin.icon)
                : "package",
          when: decl.when ?? undefined,
          // Plumbing a gutter action, link or menu runs: kept out of Search Everywhere and the keymap.
          hidden: decl.hidden ?? false,
          verbatim: true,
          // A command can call a model or a server; its toolbar button must show the click was taken.
          indicatesRunning: true,
          keywords: ["plugin", plugin.name, pluginId],
          description: tx`From plugin ${plugin.name}`,
          run: async ({ arg, ctx }: ActionContext) => {
            if (isGitActionArgument(arg)) {
              await runPluginCommand(pluginId, decl.id, null, [], arg.gitAction);
              return;
            }
            // Never use a retained Project selection after focus moves to the editor.
            const [path, paths] = commandArgs(
              arg ??
                focusedViewItem(pluginId, action.id) ??
                (ctx.projectViewFocus ? projectCommandArg(pluginId, decl.id) : undefined),
            );
            await runPluginCommand(pluginId, decl.id, path, paths);
          },
        };
        let off = registerAction(action);
        if (decl.icon?.endsWith(".svg"))
          void pluginsBackend()
            .assets(pluginId, `commandIcon/${decl.id}`)
            .then((assets) => {
              const svg = assets.find(([id]) => id === `commandIcon/${decl.id}`)?.[1];
              if (!svg || disposed) return;
              off();
              off = registerAction({ ...action, icon: pluginIconName(pluginId, { light: svg, dark: null }) });
            })
            .catch(console.warn);
        return () => {
          disposed = true;
          off();
        };
      },
      Details: CommandsDetails,
    }),
    // Offered by every theme picker while the plugin is live; `followThemeSetting` applies the selected one.
    // A theme that paints the editor also lends its editor colours to the color scheme pickers: they
    // stay under any UI theme, while "Theme default" follows the theme.
    defineUiPoint<ThemeDef>("themes", {
      title: "Themes",
      project: ({ pluginId, decl }, { plugin }) => {
        const offTheme = addContributedTheme({
          id: pluginThemeRef(pluginId, decl.id),
          label: decl.name,
          kind: decl.kind === "light" ? "light" : "dark",
          origin: plugin.name,
          ...(decl.glass ? { glass: decl.glass } : {}),
          ...(decl.backgroundImage ? { backgroundImage: decl.backgroundImage } : {}),
        });
        const offScheme = isEditorPalette(decl.tokens)
          ? addContributedScheme({
              id: pluginSchemeRef(pluginId, decl.id),
              label: decl.name,
              kind: decl.kind === "light" ? "light" : "dark",
              origin: plugin.name,
              tokens: decl.tokens,
            })
          : undefined;
        return () => {
          offTheme();
          offScheme?.();
        };
      },
      Details: ThemesDetails,
    }),
    defineUiPoint<IconThemeDecl>("iconThemes", {
      title: "File Icon Themes",
      project: ({ pluginId, decl }, { plugin }) =>
        addIconTheme({
          pluginId,
          id: decl.id,
          label: decl.label,
          origin: plugin.name,
          settingsPage: iconThemeSettingsPage(pluginId, decl.id),
        }),
      Details: IconThemesDetails,
    }),
    // Stored by the backend; listed here with a field per secret.
    defineUiPoint<SecretDecl>("secrets", { title: "Secrets", Details: SecretsDetails }),
    // Groups the plugin fills at runtime with `<group>/<id>` entries.
    defineUiPoint<SecretGroupDecl>("secretGroups", { title: "Secret Groups", Details: SecretGroupDetails }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
