/** TODO tool window, project TODO index and in-editor TODO highlighting. */
import { registerActions } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { registerEditorContribution } from "@/editor/api";
import { registerToolWindow, toolWindowService } from "@/workbench/contributions";
import { lazyComponent, hasIcon } from "@/ui";
import { useTodoBadge } from "./todoGroups";
import { installTodoReviews, useTodoHeaderMenu, useTodoView, useTodoLead } from "./todoViewState";
import { todoEditorExtension } from "./highlight";
import { syncTodoSettingsFromStorage, type TodoItem } from "@/platform/todo";
import { installTodoIndex, scanProject } from "./store";

const TodoTabs = lazyComponent(() => import("./TodoView").then((m) => m.TodoTabs));
const TodoView = lazyComponent(() => import("./TodoView").then((m) => m.TodoView));

function isTodoItem(value: unknown): value is TodoItem {
  if (!value || typeof value !== "object") return false;
  const item = value as TodoItem;
  return (
    typeof item.path === "string" &&
    typeof item.text === "string" &&
    Number.isFinite(item.line) &&
    Number.isFinite(item.col)
  );
}

function copyTarget(arg: unknown): TodoItem | null {
  const explicit = Array.isArray(arg) ? arg[0] : arg;
  if (explicit !== undefined) return isTodoItem(explicit) ? explicit : null;
  const lead = useTodoLead.getState().lead;
  return lead?.kind === "item" && isTodoItem(lead.item) ? lead.item : null;
}

export function activate(): () => void {
  const disposers = [
    installTodoIndex(),
    installTodoReviews(),
    syncTodoSettingsFromStorage(),
    registerEditorContribution({ id: "todo.highlight", order: 120, extensions: todoEditorExtension }),
    registerToolWindow({
      id: "todo",
      title: "TODO",
      icon: hasIcon("toolwindow-todo") ? "toolwindow-todo" : "list",
      anchor: "bottom",
      order: 40,
      stripe: "onUse",
      component: TodoView,
      headerContent: TodoTabs,
      headerMenu: useTodoHeaderMenu,
      useBadge: useTodoBadge,
    }),
    registerActions([
      {
        id: "todo.refresh",
        title: "Refresh TODO Items",
        category: "Tools",
        icon: "refresh",
        when: "projectOpen",
        run: () => void scanProject(),
      },
      {
        id: "todo.copyText",
        title: "Copy TODO Text",
        category: "Tools",
        when: "projectOpen",
        hidden: true,
        keymap: true,
        enabled: ({ arg }) => copyTarget(arg) !== null,
        run: ({ arg }) => {
          const item = copyTarget(arg);
          if (item) void writeClipboardText(item.text);
        },
      },
      {
        id: "todo.copyLocation",
        title: "Copy TODO Location",
        category: "Tools",
        when: "projectOpen",
        hidden: true,
        keymap: true,
        enabled: ({ arg }) => copyTarget(arg) !== null,
        run: ({ arg }) => {
          const item = copyTarget(arg);
          if (item) void writeClipboardText(item.path + ":" + String(item.line + 1));
        },
      },
      {
        id: "todo.showCurrentFile",
        title: "Show TODO Items in Current File",
        category: "Tools",
        icon: "todo",
        when: "projectOpen",
        run: () => {
          useTodoView.getState().setTab("file");
          toolWindowService().show("todo", true);
        },
      },
    ]),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
