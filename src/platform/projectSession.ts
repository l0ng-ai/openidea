import { useProject } from "./project";
import { useRemote } from "./remote";

let session = 0;
useProject.subscribe((s, prev) => {
  if (s.project?.root !== prev.project?.root) session++;
});
useRemote.subscribe((s, prev) => {
  if (s.session !== prev.session) session++;
});

/** Metadata refreshes preserve undo history. A different backend can reuse both the root and edit IDs. */
export const projectSession = () => session;
