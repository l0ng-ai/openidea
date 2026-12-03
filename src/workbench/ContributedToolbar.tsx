/** Plugin action slots in existing editor and main toolbars. */
import { useActions } from "@/platform/actions";
import { useContextKeys, evaluateWhen, type ContextValue } from "@/platform/context";
import { IconButton } from "@/ui";
import { useMenuSlotItems } from "./contributions";
import { keepFocusOnPress } from "./focus";
export function ContributedToolbar({
  slot,
  whenContext,
  defaultArg,
}: {
  slot: string;
  whenContext?: Record<string, ContextValue>;
  defaultArg?: string;
}) {
  const actions = useActions((s) => s.actions);
  const items = useMenuSlotItems((s) => s.slots[slot]);
  useContextKeys();
  return (
    <>
      {(items ?? [])
        .filter((i) => evaluateWhen(i.when ?? undefined, whenContext))
        .map((i) => (
          <IconButton
            key={i.action}
            icon={actions.get(i.action)?.icon ?? i.icon ?? "plugin"}
            action={i.action}
            actionArg={i.arg ?? defaultArg}
            title={i.label}
            size="small"
            onMouseDown={keepFocusOnPress}
          />
        ))}
    </>
  );
}
