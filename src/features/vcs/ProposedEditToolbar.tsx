import { answerProposedEdit } from "@/workbench/review/proposedEdit";
import { Button } from "@/ui";

export function ProposedEditToolbar({ id }: { id: number }) {
  return (
    <>
      <Button size="small" variant="primary" onClick={() => answerProposedEdit(id, true)}>
        Accept
      </Button>
      <Button size="small" onClick={() => answerProposedEdit(id, false)}>
        Reject
      </Button>
    </>
  );
}
