import { create } from "zustand";
import type { PluginFailure } from "@/bindings";
import type { ReportTarget } from "./reportIssue";

export interface PluginIssueDraft {
  pluginId: string;
  pluginName: string;
  failure: PluginFailure;
  target: ReportTarget;
}

export const usePluginIssueReport = create<{ draft: PluginIssueDraft | null }>(() => ({
  draft: null,
}));

export function openPluginIssueReport(draft: PluginIssueDraft): void {
  usePluginIssueReport.setState({ draft });
}

export function closePluginIssueReport(): void {
  usePluginIssueReport.setState({ draft: null });
}
