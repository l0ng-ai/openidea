import { expect, it } from "vitest";
import { IDEA_ACTIONS } from "@/platform/ideaActions";

it("translates IDEA's Git Log copy action ids", () => {
  expect(IDEA_ACTIONS["Vcs.CopyRevisionNumberAction"]).toBe("vcs.log.copyRevision");
  expect(IDEA_ACTIONS["Vcs.CopyCommitSubjectAction"]).toBe("vcs.log.copyCommitSubject");
});
