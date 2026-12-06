import { refreshLogDetails } from "./logDetails";
import { logState, reloadLog, useGitLog } from "./logStore";
import { useVcs } from "./store";

export function invalidateLogRefs() {
  useVcs.setState((s) => ({ refsVersion: s.refsVersion + 1 }));
}

export function refreshLogView(id = useGitLog.getState().shownLog) {
  if (logState(id).loading) return;
  const tab = useGitLog.getState().logTabs.find((entry) => entry.id === id);
  const roots = tab?.repositories?.length ? tab.repositories : tab?.repo ? [tab.repo] : useVcs.getState().roots;
  invalidateLogRefs();
  void reloadLog({ preserve: true }, id);
  void refreshLogDetails(roots);
}
