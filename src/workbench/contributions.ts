/**
 * Workbench extension points. Features contribute UI here instead of the
 * workbench importing features, so feature folders stay independent:
 *
 *   registerToolWindow({ id: "project", title: "Project", icon: "folder",
 *                        anchor: "left", component: ProjectView });
 *
 * The workbench renders whatever is registered; the action
 * `toolwindow.<id>` toggles it (registered automatically).
 */
export * from "./contributions/registry";
export * from "./contributions/editor";
export * from "./contributions/shellServices";
export * from "./contributions/services";
export * from "./contributions/fileDecorations";
export * from "./contributions/settings";
export * from "./contributions/searchPlugins";
export * from "./contributions/menus";
export * from "./contributions/vcs";
export * from "./contributions/runDebug";
export * from "./contributions/tasks";
export * from "./contributions/bookmarks";
