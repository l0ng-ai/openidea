/** How the Coverage tool window follows the editor, in its ⋮ menu. Remembered; off by default, as in IDEA. */
import { create } from "zustand";
import type { MenuItem } from "@/ui";

const KEY = "openidea.coverage.view.v1";

interface CoverageViewOptions {
  /** Always Select Opened File: the tree selects the file of the active editor tab. */
  selectOpened: boolean;
  /** Navigate with Single Click: selecting a file opens it. */
  navigateOnClick: boolean;
}

function loadOptions(): CoverageViewOptions {
  let saved: Partial<CoverageViewOptions> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    /* Storage may be unavailable. */
  }
  return { selectOpened: saved?.selectOpened === true, navigateOnClick: saved?.navigateOnClick === true };
}

export const useCoverageViewOptions = create<CoverageViewOptions>(loadOptions);

useCoverageViewOptions.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* Storage may be unavailable. */
  }
});

export function useCoverageHeaderMenu(): MenuItem[] {
  const { selectOpened, navigateOnClick } = useCoverageViewOptions();
  return [
    {
      id: "selectOpened",
      label: "Always Select Opened File",
      checked: selectOpened,
      run: () => useCoverageViewOptions.setState({ selectOpened: !selectOpened }),
    },
    {
      id: "navigateOnClick",
      label: "Navigate with Single Click",
      checked: navigateOnClick,
      run: () => useCoverageViewOptions.setState({ navigateOnClick: !navigateOnClick }),
    },
  ];
}
