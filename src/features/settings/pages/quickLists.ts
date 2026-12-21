import { APPEARANCE_GROUP } from "./behavior";
import { lazyPage } from "./lazyPage";
import type { PageSpec } from "./spec";

const QuickListsEditor = lazyPage("quickLists", () => import("./QuickListsBody").then((m) => m.QuickListsEditor));

export const QUICK_LISTS_PAGE: PageSpec = {
  id: "quickLists",
  title: "Quick Lists",
  group: APPEARANCE_GROUP,
  order: 1.7,
  keywords: ["quick list", "quick lists", "popup", "menu", "shortcut", "actions"],
  sections: [
    {
      options: [
        {
          kind: "custom",
          label: "Quick Lists",
          keywords: ["Display name", "Description", "Add Action", "Add Separator", "Keymap"],
          component: QuickListsEditor,
        },
      ],
    },
  ],
};
