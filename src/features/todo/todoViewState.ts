/** What the TODO window shows and how; the window itself loads when it is shown. */
import { create } from "zustand";
import { useProject } from "@/platform/project";
import { toolWindowService } from "@/workbench/contributions";
import { type MenuItem } from "@/ui";
import { BUILTIN_TODO_SCOPES, type TodoScope } from "./model";
import { provideTodoReview, type TodoReview } from "@/workbench/todoReview";
import type { TodoGroup } from "./model";
import type { TodoItem } from "@/platform/todo";

/** The selected TODO node, shared with the copy actions' selection fallback. */
export const useTodoLead = create<{ lead: Node | null }>(() => ({ lead: null }));

export type Node =
  | { kind: "dir"; key: string; label: string; groups: TodoGroup[] }
  | { kind: "file"; key: string; group: TodoGroup }
  | { kind: "item"; key: string; item: TodoItem };

export type ScopeTab = "project" | "file" | "scope" | "changes";
export type ReviewId = `review:${number}`;
export type Tab = ScopeTab | ReviewId;

interface ReviewTab {
  id: ReviewId;
  review: TodoReview;
  collapsed: Set<string>;
}

export function isReviewId(tab: Tab): tab is ReviewId {
  return tab.startsWith("review:");
}

const SCOPE_KEY = "openidea.todo.scope.v1";

function loadScope(): TodoScope {
  try {
    const v = globalThis.localStorage?.getItem(SCOPE_KEY);
    if (v && (BUILTIN_TODO_SCOPES.some((s) => s.value === v) || v.startsWith("custom:"))) return v as TodoScope;
  } catch {
    /* storage unavailable */
  }
  return "projectFiles";
}

interface ViewState {
  tab: ScopeTab;
  activeReview: ReviewId | null;
  reviewTabs: ReviewTab[];
  /** Hidden keywords (filter). */
  hidden: string[];
  collapsed: Set<string>;
  /** The Scope Based tab's scope. */
  scope: TodoScope;
  /** The Changes tab's change list (null: the active one). */
  changelist: string | null;
  setTab(tab: ScopeTab): void;
  setScope(scope: TodoScope): void;
  toggleKeyword(k: string): void;
  showAll(): void;
}

export const useTodoView = create<ViewState>((set) => ({
  tab: "project",
  activeReview: null,
  reviewTabs: [],
  hidden: [],
  collapsed: new Set(),
  scope: loadScope(),
  changelist: null,
  setTab: (tab) => {
    useTodoLead.setState({ lead: null });
    set({ tab, activeReview: null });
  },
  setScope: (scope) => {
    set({ scope });
    try {
      globalThis.localStorage?.setItem(SCOPE_KEY, scope);
    } catch {
      /* storage unavailable */
    }
  },
  toggleKeyword: (k) =>
    set((s) => ({ hidden: s.hidden.includes(k) ? s.hidden.filter((h) => h !== k) : [...s.hidden, k] })),
  showAll: () => set({ hidden: [] }),
}));

let reviewSequence = 0;

/** The current collapsed nodes of review `id`, or of the scope tabs. */
export function currentCollapsed(id: ReviewId | null): Set<string> {
  const state = useTodoView.getState();
  return new Set(state.reviewTabs.find((tab) => tab.id === id)?.collapsed ?? state.collapsed);
}

/** Collapsed file groups of review `id`, or of the scope tabs. */
export function setCollapsed(id: ReviewId | null, collapsed: Set<string>) {
  useTodoView.setState((state) =>
    id ? { reviewTabs: state.reviewTabs.map((tab) => (tab.id === id ? { ...tab, collapsed } : tab)) } : { collapsed },
  );
}

export function closeReview(id: string) {
  useTodoView.setState((state) => {
    const at = state.reviewTabs.findIndex((tab) => tab.id === id);
    if (at === -1) return state;
    const reviewTabs = state.reviewTabs.filter((tab) => tab.id !== id);
    if (state.activeReview === id) useTodoLead.setState({ lead: null });
    return {
      reviewTabs,
      activeReview:
        state.activeReview === id ? (reviewTabs[Math.min(at, reviewTabs.length - 1)]?.id ?? null) : state.activeReview,
    };
  });
}

export function installTodoReviews() {
  const clear = () => {
    useTodoLead.setState({ lead: null });
    useTodoView.setState({ reviewTabs: [], activeReview: null });
  };
  const dispose = provideTodoReview((review) => {
    useTodoView.setState((state) => {
      const existing = state.reviewTabs.find((tab) => tab.review === review);
      if (existing) return { activeReview: existing.id };
      const id: ReviewId = `review:${++reviewSequence}`;
      return { reviewTabs: [...state.reviewTabs, { id, review, collapsed: new Set() }], activeReview: id };
    });
    toolWindowService().show("todo", true);
  });
  const unsubscribe = useProject.subscribe((state, before) => {
    if (state.project !== before.project) clear();
  });
  return () => {
    dispose();
    unsubscribe();
    clear();
  };
}

// View options (persisted), in the tool window's ⋮ menu. IDEA's defaults:
// preview on, no autoscroll, files not grouped by directory.
const OPTIONS_KEY = "openidea.todo.view.v1";

interface TodoViewOptions {
  preview: boolean;
  autoscroll: boolean;
  groupByDirectory: boolean;
}

function loadOptions(): Partial<TodoViewOptions> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(OPTIONS_KEY) ?? "{}") as Partial<TodoViewOptions>;
  } catch {
    return {};
  }
}

export const useTodoViewOptions = create<TodoViewOptions>(() => ({
  preview: true,
  autoscroll: false,
  groupByDirectory: false,
  ...loadOptions(),
}));

useTodoViewOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

/** The TODO tool window's ⋮ menu entries. */
export function useTodoHeaderMenu(): MenuItem[] {
  const o = useTodoViewOptions();
  const review = useTodoView((state) => state.activeReview !== null);
  const items: MenuItem[] = [
    { kind: "header", label: "Group By" },
    {
      id: "groupByDirectory",
      label: "Directory",
      checked: o.groupByDirectory,
      run: () => useTodoViewOptions.setState({ groupByDirectory: !o.groupByDirectory }),
    },
    { kind: "separator" },
    {
      id: "preview",
      label: "Show Preview",
      checked: o.preview,
      run: () => useTodoViewOptions.setState({ preview: !o.preview }),
    },
  ];
  if (!review)
    items.push({
      id: "autoscroll",
      label: "Autoscroll to Source",
      checked: o.autoscroll,
      run: () => useTodoViewOptions.setState({ autoscroll: !o.autoscroll }),
    });
  return items;
}
