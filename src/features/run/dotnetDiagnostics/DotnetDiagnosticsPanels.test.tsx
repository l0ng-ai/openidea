import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "@/platform/i18n";
import { CountersPanel, GcHeapPanel } from "./DotnetDiagnosticsPanels";
import type { DotnetCountersTab, GcHeapTab } from "./store";

const counters = (status: DotnetCountersTab["status"]): DotnetCountersTab => ({
  kind: "dotnetCounters",
  id: "c",
  title: "Counters: Shop",
  target: { kind: "run", run: 7 },
  values: null,
  status,
  error: null,
});

const heapTab: GcHeapTab = {
  kind: "gcHeap",
  id: "h",
  title: "Heap: Shop",
  target: { kind: "run", run: 7 },
  heap: {
    pid: 1,
    file: "/cache/gcdumps/1/dotnet-1.gcdump",
    bytes: 64,
    objects: 2,
    types: [{ name: "Shop.Order", module: "Shop.dll", count: 2, size: 32, total: 64 }],
  },
  capturing: false,
  error: null,
  filter: "",
};

afterEach(async () => {
  await act(async () => {
    await setLocale("en");
  });
});

describe(".NET diagnostics panels in Chinese", () => {
  it("translate their button tooltips and the filter field", async () => {
    await act(async () => {
      await setLocale("zh");
    });
    const running = render(<CountersPanel tab={counters("running")} />);
    expect(screen.getByRole("button", { name: "停止监视" })).toBeInTheDocument();
    running.unmount();
    render(<CountersPanel tab={counters("stopped")} />);
    expect(screen.getByRole("button", { name: "重新监视" })).toBeInTheDocument();
    render(<GcHeapPanel tab={heapTab} />);
    expect(screen.getByRole("button", { name: "重新捕获" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制路径" })).toBeInTheDocument();
    const filter = screen.getByLabelText("筛选类型");
    expect(filter).toHaveAttribute("placeholder", "筛选类型");
  });
});
