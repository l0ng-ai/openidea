/**
 * PyCharm's Plots tool window (SciView): matplotlib figures of Python runs, debug sessions and the
 * Python Console, the selected one in the image viewer (zoom, fit, 1:1) beside a column of thumbnails.
 */
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { IconButton, listNavigate, T } from "@/ui";
import { ImageViewer } from "@/features/viewers/ImageViewer";
import { clearPlots, copyPlot, removePlot, savePlot, usePlots } from "./store";
import styles from "./Plots.module.css";

function Thumbnail({
  path,
  index,
  selected,
  tabStop,
}: {
  path: string;
  index: number;
  selected: boolean;
  tabStop: boolean;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let current = true;
    call(commands.fsReadImage(path))
      .then((url) => current && setSrc(url))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [path]);
  // A key step or a new figure can select a thumbnail below the fold; focus follows while it is in the column.
  useEffect(() => {
    const button = ref.current;
    if (!selected || !button) return;
    if (button.parentElement?.contains(document.activeElement)) button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const n = index + 1;
  return (
    <button
      ref={ref}
      type="button"
      role="option"
      aria-selected={selected}
      tabIndex={tabStop ? 0 : -1}
      aria-label={tx`Plot ${n}`}
      className={clsx(styles.thumbnail, selected && styles.selected)}
      onClick={() => usePlots.setState({ selected: path })}
    >
      {src && <img src={src} alt="" draggable={false} />}
    </button>
  );
}

export function PlotsView() {
  const plots = usePlots((s) => s.plots);
  const selected = usePlots((s) => s.selected);
  if (!plots.length)
    return (
      <div className={styles.empty}>
        <T>Figures that Python code shows with plt.show() appear here.</T>
      </div>
    );
  const tabStop = selected !== null && plots.includes(selected) ? selected : plots[0];
  return (
    <div className={styles.root}>
      <div className={styles.viewer}>
        {selected && <ImageViewer key={selected} input={{ kind: "plot", key: selected, path: selected }} />}
      </div>
      <div
        className={styles.thumbnails}
        role="listbox"
        aria-label={tx("Plots")}
        onKeyDown={(e) => {
          if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          const state = usePlots.getState();
          const active = state.selected === null ? -1 : state.plots.indexOf(state.selected);
          const next = listNavigate(e.key, { items: state.plots, active });
          if (next === null) return;
          e.preventDefault();
          if (next >= 0) usePlots.setState({ selected: state.plots[next] });
        }}
      >
        {plots.map((path, i) => (
          <Thumbnail key={path} path={path} index={i} selected={path === selected} tabStop={path === tabStop} />
        ))}
      </div>
    </div>
  );
}

export function PlotsHeaderActions() {
  const selected = usePlots((s) => s.selected);
  const any = usePlots((s) => s.plots.length > 0);
  return (
    <>
      <IconButton
        icon="download"
        size="small"
        title="Save as PNG"
        disabled={!selected}
        onClick={() => selected && void savePlot(selected)}
      />
      <IconButton
        icon="copy"
        size="small"
        title="Copy to Clipboard"
        disabled={!selected}
        onClick={() => selected && copyPlot(selected)}
      />
      <IconButton
        icon="close"
        size="small"
        title="Delete Plot"
        disabled={!selected}
        onClick={() => selected && removePlot(selected)}
      />
      <IconButton icon="trash" size="small" title="Delete All Plots" disabled={!any} onClick={clearPlots} />
    </>
  );
}
