/** The Usages window's ⋮ menu entries. */
import type { MenuItem } from "@/ui";
import { useUsagesOptions } from "./usages";

export function useUsagesHeaderMenu(): MenuItem[] {
  const preview = useUsagesOptions((s) => s.preview);
  const autoscroll = useUsagesOptions((s) => s.autoscroll);
  const openInNewTab = useUsagesOptions((s) => s.openInNewTab);
  return [
    {
      id: "preview",
      label: "Preview Source",
      checked: preview,
      run: () => useUsagesOptions.setState({ preview: !preview }),
    },
    {
      id: "autoscroll",
      label: "Autoscroll to Source",
      checked: autoscroll,
      run: () => useUsagesOptions.setState({ autoscroll: !autoscroll }),
    },
    {
      id: "openInNewTab",
      label: "Open Results in New Tab",
      checked: openInNewTab,
      run: () => useUsagesOptions.setState({ openInNewTab: !openInNewTab }),
    },
  ];
}
