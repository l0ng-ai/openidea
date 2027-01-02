/** Plugin action slots in existing editor and main toolbars. */
import { useActions } from "@/platform/actions";
import { useContextKeys, evaluateWhen, getContext, type ContextValue } from "@/platform/context";
import { IconButton } from "@/ui";
import { useMenuSlotItems } from "./contributions";
import { keepFocusOnPress } from "./focus";
import { MoreActions } from "./MoreActions";

type WhenContext = Record<string, ContextValue>;

export function ContributedToolbar({
  slot,
  whenContext,
  defaultArg,
  fitting = Infinity,
}: {
  slot: string;
  /** Keys beside the IDE's own. With several (one for each selected node), `when` has to hold for all of them. */
  whenContext?: WhenContext | readonly WhenContext[];
  defaultArg?: string;
  /** How many buttons the toolbar has room for: with more, the last ones go to a More Actions menu. */
  fitting?: number;
}) {
  const actions = useActions((s) => s.actions);
  const items = useMenuSlotItems((s) => s.slots[slot]);
  useContextKeys();
  if (!items?.length) return null;
  const contexts = [whenContext ?? {}].flat().map((keys: WhenContext) => ({ ...getContext(), ...keys }));
  const shown = items
    .filter((i) => contexts.every((context) => evaluateWhen(i.when ?? undefined, context)))
    .map((i) => ({ ...i, icon: actions.get(i.action)?.icon ?? i.icon ?? "plugin", arg: i.arg ?? defaultArg }));
  // The menu's button takes the room of one.
  const buttons = shown.length > fitting ? Math.max(0, fitting - 1) : shown.length;
  return (
    <>
      {shown.slice(0, buttons).map((i) => (
        <IconButton
          key={i.action}
          icon={i.icon}
          action={i.action}
          actionArg={i.arg}
          title={i.label}
          size="small"
          onMouseDown={keepFocusOnPress}
        />
      ))}
      {shown.length > buttons && (
        <MoreActions
          items={shown.slice(buttons).map(({ action, label, icon, arg }) => ({
            kind: "action",
            action,
            label,
            verbatim: true,
            icon,
            arg,
          }))}
        />
      )}
    </>
  );
}
