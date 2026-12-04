/**
 * Run Anything 的 `open` 命令：列出最近项目，选择后交给 Open Recent 的窗口策略。
 * 这里只提供候选；窗口聚焦和新建仍由 file.openRecentProject 的既有实现负责。
 */
import type { RunAnythingItem, RunAnythingProvider } from "@/workbench/contributions";
import { filterRecent, loadRecent, openRecent, useRecent, type RecentMatch } from "./recent";

/** 解析 `open` / `open <筛选词>`，返回筛选词；其他命令返回 null。 */
export function openFilter(text: string): string | null {
  const match = /^open(?:\s+(.*))?$/i.exec(text.trim());
  return match ? (match[1] ?? "") : null;
}

let loadingRecent: Promise<void> | null = null;

/**
 * 首次需要时再加载最近项目，并合并同时发生的请求；
 * 避免 Run Anything 每次按键都重复发 IPC。
 */
function ensureRecent() {
  if (useRecent.getState().loaded || loadingRecent) return;
  loadingRecent = loadRecent().finally(() => {
    loadingRecent = null;
  });
}

/**
 * 最近项目的一行候选：标签是项目名，详情是路径和分支。
 * 打开项目不是 shell 命令，因此不计入 Run Anything 的命令历史。
 */
function projectItem(match: RecentMatch): RunAnythingItem {
  const branch = match.project.branch ? ` · ${match.project.branch}` : "";
  return {
    key: match.project.path,
    label: match.project.name,
    detail: `${match.displayPath}${branch}`,
    icon: "folder",
    completion: `open ${match.project.name}`,
    addToHistory: false,
    run: () => void openRecent(match.project, "new"),
  };
}

/**
 * `open` 的 Run Anything provider。
 * 项目已打开时由 Open Recent 聚焦对应窗口；未打开时按 `new` 策略新建窗口。
 */
export const projectsRunAnything: RunAnythingProvider = {
  id: "welcome.projects",
  group: "Recent Projects",
  order: 5,
  items(query) {
    const filter = openFilter(query);
    if (filter === null) return [];
    ensureRecent();
    const { projects, loaded, home } = useRecent.getState();
    return loaded ? filterRecent(projects, filter, home).map(projectItem) : [];
  },
  subscribe(listener) {
    ensureRecent();
    return useRecent.subscribe((state, previous) => {
      if (state.projects !== previous.projects || state.loaded !== previous.loaded) listener();
    });
  },
};
