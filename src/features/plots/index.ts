/** Plots tool window: matplotlib figures of Python runs (`IdeEvent::PlotAdded`, see `ide-run/src/plots`). */
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { lazyComponent } from "@/ui";
import { registerToolWindow, toolWindowService } from "@/workbench/contributions";
import { addPlot, usePlots } from "./store";

const ID = "plots";

export function activate(): () => void {
  const disposers = [
    registerToolWindow({
      id: ID,
      title: "Plots",
      icon: "image",
      anchor: "right",
      // Listed under the stripe's "…" until the first figure arrives.
      stripe: "onUse",
      sessionContent: true,
      component: lazyComponent(() => import("./PlotsView").then((m) => m.PlotsView)),
      headerActions: lazyComponent(() => import("./PlotsView").then((m) => m.PlotsHeaderActions)),
    }),
    // PyCharm brings the window up, without focus, when a figure arrives.
    onIdeEvent("plotAdded", (e) => {
      if (addPlot(e.path)) toolWindowService().show(ID, false);
    }),
    // Figures are saved under the project's cache folder by its runs: another project starts empty.
    // Reconnecting a remote window reopens the same project on the same host, so its figures stay.
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root && !useRemote.getState().reconnecting)
        usePlots.setState({ plots: [], selected: null });
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
