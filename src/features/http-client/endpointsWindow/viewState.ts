/** The Endpoints window's options and filters; the window itself loads when it is shown. */
import { create } from "zustand";
import { type MenuItem } from "@/ui";

export const ENDPOINTS_WINDOW = "endpoints";
const OPTIONS_KEY = "openidea.endpoints.view.v1";

interface ViewOptions {
  groupByFile: boolean;
  autoscroll: boolean;
  details: boolean;
}

function loadOptions(): Partial<ViewOptions> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(OPTIONS_KEY) ?? "{}") as Partial<ViewOptions>;
  } catch {
    return {};
  }
}

export const useEndpointsViewOptions = create<ViewOptions>(() => ({
  groupByFile: false,
  autoscroll: false,
  details: true,
  ...loadOptions(),
}));

useEndpointsViewOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

export type DetailsTab = "http" | "docs";

interface ViewState {
  query: string;
  hiddenModules: Set<string>;
  hiddenTypes: Set<string>;
  hiddenFrameworks: Set<string>;
  collapsed: Set<string>;
  tab: DetailsTab;
  currentId: string | null;
  /** Show All Endpoints of Module: only the endpoints of this module folder. */
  scope: string | null;
}

export const useEndpointsView = create<ViewState>(() => ({
  query: "",
  hiddenModules: new Set(),
  hiddenTypes: new Set(),
  hiddenFrameworks: new Set(),
  collapsed: new Set(),
  tab: "http",
  currentId: null,
  scope: null,
}));

export function resetEndpointsView(): void {
  useEndpointsView.setState({
    query: "",
    hiddenModules: new Set(),
    hiddenTypes: new Set(),
    hiddenFrameworks: new Set(),
    collapsed: new Set(),
    currentId: null,
    scope: null,
  });
}

/** Only the endpoints of the module at `dir`, whatever was filtered or searched before. */
export function showModuleEndpoints(dir: string): void {
  resetEndpointsView();
  useEndpointsView.setState({ scope: dir });
}

export function useEndpointsHeaderMenu(): MenuItem[] {
  const o = useEndpointsViewOptions();
  const toggle = (key: keyof ViewOptions) => () => useEndpointsViewOptions.setState({ [key]: !o[key] });
  return [
    { id: "group", label: "Group by File", checked: o.groupByFile, run: toggle("groupByFile") },
    { id: "details", label: "Show Details", checked: o.details, run: toggle("details") },
    { id: "autoscroll", label: "Autoscroll to Source", checked: o.autoscroll, run: toggle("autoscroll") },
  ];
}
