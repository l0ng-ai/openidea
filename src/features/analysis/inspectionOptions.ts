/** Options of the Inspection Results tool window, read by its header before the view loads. */
import { create } from "zustand";
import type { MenuItem } from "@/ui";

const OPTIONS_KEY = "openidea.inspection.view.v1";

interface InspectionOptions {
  groupBySeverity: boolean;
  autoscroll: boolean;
}

function loadOptions(): Partial<InspectionOptions> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(OPTIONS_KEY) ?? "{}") as Partial<InspectionOptions>;
  } catch {
    return {};
  }
}

export const useInspectionOptions = create<InspectionOptions>(() => ({
  groupBySeverity: false,
  autoscroll: false,
  ...loadOptions(),
}));

useInspectionOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

/** The Inspection Results tool window's ⋮ menu entries. */
export function useInspectionHeaderMenu(): MenuItem[] {
  const o = useInspectionOptions();
  return [
    {
      id: "groupBySeverity",
      label: "Group by Severity",
      checked: o.groupBySeverity,
      run: () => useInspectionOptions.setState({ groupBySeverity: !o.groupBySeverity }),
    },
    {
      id: "autoscroll",
      label: "Autoscroll to Source",
      checked: o.autoscroll,
      run: () => useInspectionOptions.setState({ autoscroll: !o.autoscroll }),
    },
  ];
}
