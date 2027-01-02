import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { useVcs } from "./store";
import { forgetIncoming } from "./svnIncoming";
import { clearSvnUpdates } from "./svnUpdateInfo";

const DETECTION_ERRORS = "svn.workingCopies.detectionErrors";

/**
 * IntelliJ's "Svn Roots Detection Errors" balloon: shown while a working copy cannot be read,
 * its Fix it shows this tab; gone once the copies read again.
 */
export function reportDetectionErrors(failed: boolean) {
  const service = notifications();
  if (!failed) {
    service.expire?.(DETECTION_ERRORS);
    return;
  }
  service.notify({
    group: "vcs",
    key: DETECTION_ERRORS,
    level: "error",
    title: tx("Errors found while detecting Subversion working copies."),
    sticky: true,
    actions: [
      {
        label: tx("Fix it"),
        run: () => {
          service.expire?.(DETECTION_ERRORS);
          void executeAction("svn.showWorkingCopies");
        },
      },
    ],
  });
}

/**
 * The project's side of the Subversion tabs: when the working copies change, each is read
 * (`svn info`, no server) and one that cannot be is reported, whether or not its tab is open, as
 * IntelliJ detects them; another project starts with no Update Info tabs, Incoming or balloon.
 */
export function installSvnToolWindow(): () => void {
  let generation = 0;
  let lastRoots = "";
  const detect = () => {
    const { roots, kinds } = useVcs.getState();
    const svnRoots = roots.filter((r) => kinds[r] === "subversion");
    const key = svnRoots.join("\0");
    if (key === lastRoots) return;
    lastRoots = key;
    const mine = ++generation;
    if (!svnRoots.length) {
      reportDetectionErrors(false);
      return;
    }
    void Promise.all(
      svnRoots.map((root) =>
        call(commands.svnWorkingCopyInfo(nextRequestId(), root)).then(
          () => true,
          () => false,
        ),
      ),
    ).then((read) => mine === generation && reportDetectionErrors(read.includes(false)));
  };
  const offVcs = useVcs.subscribe(detect);
  const offProject = useProject.subscribe((s, previous) => {
    if (s.project === previous.project) return;
    clearSvnUpdates();
    forgetIncoming();
    lastRoots = "";
    generation++;
    reportDetectionErrors(false);
  });
  detect();
  return () => {
    offVcs();
    offProject();
  };
}
