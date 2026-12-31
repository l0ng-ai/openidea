import { IconButton } from "@/ui";
import { shortcutLabel } from "@/platform/keymap";
import styles from "./Database.module.css";

/**
 * The buttons that change the rows of a table or query result, in the order of IDEA's data editor
 * toolbar. Always shown: where the rows cannot be edited they are disabled, and a notice says why.
 */
export function EditButtons({
  canAdd,
  canDelete,
  canSubmit,
  onAdd,
  onDelete,
  onRevert,
  onPreview,
  onSubmit,
}: {
  canAdd: boolean;
  canDelete: boolean;
  /** There are changes that can be submitted, or reverted. */
  canSubmit: boolean;
  onAdd: () => void;
  onDelete: () => void;
  onRevert: () => void;
  onPreview: () => void;
  onSubmit: () => void;
}) {
  return (
    <>
      <span className={styles.toolbarSeparator} />
      <IconButton
        icon="plus"
        title="Add Row"
        shortcut={shortcutLabel("db.addRow")}
        disabled={!canAdd}
        onClick={onAdd}
      />
      <IconButton
        icon="minus"
        title="Delete Rows"
        shortcut={shortcutLabel("db.deleteRows")}
        disabled={!canDelete}
        onClick={onDelete}
      />
      <IconButton
        icon="revert"
        title="Revert"
        shortcut={shortcutLabel("db.revertChanges")}
        disabled={!canSubmit}
        onClick={onRevert}
      />
      <IconButton
        icon="db-preview-changes"
        title="Preview Pending Changes"
        shortcut={shortcutLabel("db.previewChanges")}
        disabled={!canSubmit}
        onClick={onPreview}
      />
      <IconButton
        icon="arrow-up"
        title="Submit"
        shortcut={shortcutLabel("db.submitChanges")}
        disabled={!canSubmit}
        onClick={onSubmit}
      />
      <span className={styles.toolbarSeparator} />
    </>
  );
}
