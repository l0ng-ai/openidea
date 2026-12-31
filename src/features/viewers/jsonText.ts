import type { Action } from "@/platform/actions";
import { lazyComponent } from "@/ui";
import { editorService, type EditorInput, type EditorKindContribution } from "@/workbench/contributions";

/** JSON that is not in a file, such as a line of console output. */
export interface JsonText {
  json: string;
  /** Names the tab. */
  name: string;
}

const KIND = "json-text";
const MAX_TITLE = 50;

/** The keys of the open tabs by what they show, so showing the same again comes back to its tab. */
const openTabs = new Map<string, string>();
let lastTab = 0;

const dataOf = (input: EditorInput) => input.data as JsonText;
const contentOf = ({ name, json }: JsonText) => `${name}\n${json}`;

/** The name, its middle left out when long. */
function title({ name }: JsonText): string {
  if (name.length <= MAX_TITLE) return name || "JSON";
  return `${name.slice(0, MAX_TITLE / 2)}…${name.slice(1 - MAX_TITLE / 2)}`;
}

/** Not `restorable`: like the output it comes from, it ends with the window. */
export const jsonTextKind: EditorKindContribution = {
  kind: KIND,
  component: lazyComponent(() => import("./JsonTextViewer").then((m) => m.JsonTextViewer)),
  title: (input) => title(dataOf(input)),
  icon: () => "file-json",
  keepAlive: true,
  onClose: (input) => {
    const content = contentOf(dataOf(input));
    if (openTabs.get(content) === input.key) openTabs.delete(content);
  },
};

/** Opens a `JsonText` formatted in a read-only tab; other features run it with their text. */
export const showJsonText: Action = {
  id: "viewer.showJson",
  title: "Show as JSON",
  hidden: true,
  run: async ({ arg }) => {
    const data = arg as JsonText | undefined;
    if (!data) return;
    const content = contentOf(data);
    const key = openTabs.get(content) ?? `${KIND}:${++lastTab}`;
    openTabs.set(content, key);
    await editorService().openInput({ kind: KIND, key, data }, { focus: true });
  },
};
