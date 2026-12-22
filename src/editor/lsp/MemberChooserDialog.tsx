import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import clsx from "clsx";
import { Dialog, Icon } from "@/ui";
import { useMemberChooser, type MemberChooserRequest } from "./memberChooser";
import styles from "./MemberChooserDialog.module.css";

export function MemberChooserDialog() {
  const request = useMemberChooser((s) => s.request);
  if (!request) return null;
  return <MemberChooserInner key={request.seq} request={request} />;
}

/** Rows `from`..`to` (either way round) as a set of indexes. */
function range(from: number, to: number): Set<number> {
  const out = new Set<number>();
  for (let i = Math.min(from, to); i <= Math.max(from, to); i++) out.add(i);
  return out;
}

function MemberChooserInner({ request }: { request: MemberChooserRequest }) {
  const { members } = request;
  const [selected, setSelected] = useState<ReadonlySet<number>>(
    () => new Set(members.flatMap((m, i) => (m.checked ? [i] : []))),
  );
  const [active, setActive] = useState(0);
  const anchor = useRef(0);
  const table = useRef<HTMLDivElement>(null);
  const allSelected = selected.size === members.length;

  useEffect(() => {
    table.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const finish = (ids: string[] | null) => {
    if (useMemberChooser.getState().request === request) useMemberChooser.setState({ request: null });
    request.resolve(ids);
    request.view.focus();
  };

  /** Moves the active row; with Shift the selection grows from the anchor, else it is that row alone. */
  const moveTo = (index: number, extend: boolean) => {
    const next = Math.max(0, Math.min(members.length - 1, index));
    setActive(next);
    if (extend) setSelected(range(anchor.current, next));
    else {
      anchor.current = next;
      setSelected(new Set([next]));
    }
  };

  const toggle = (index: number) => {
    anchor.current = index;
    setActive(index);
    setSelected((all) => {
      const next = new Set(all);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  };

  const onClickRow = (index: number, e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey) toggle(index);
    else moveTo(index, e.shiftKey);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step) moveTo(active + step, e.shiftKey);
    else if (e.key === "Home") moveTo(0, e.shiftKey);
    else if (e.key === "End") moveTo(members.length - 1, e.shiftKey);
    else if (e.key === " ") toggle(active);
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") setSelected(new Set(members.keys()));
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <Dialog
      open
      onClose={() => finish(null)}
      title={request.title}
      className={styles.dialog}
      width={520}
      minWidth={320}
      minHeight={300}
      resizable="both"
      buttons={[
        {
          label: "OK",
          role: "default",
          disabled: !selected.size,
          onClick: () => finish(members.filter((_, i) => selected.has(i)).map((m) => m.id)),
        },
        {
          label: allSelected ? "Select None" : "Select All",
          onClick: () => setSelected(allSelected ? new Set() : new Set(members.keys())),
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.body}>
        <div
          ref={table}
          className={styles.table}
          role="listbox"
          aria-multiselectable="true"
          aria-label={request.title}
          aria-activedescendant={`member-${request.seq}-${active}`}
          tabIndex={0}
          data-autofocus
          onKeyDown={onKeyDown}
        >
          {members.map((m, i) => (
            <div key={m.id}>
              {m.group && m.group !== members[i - 1]?.group && (
                <div className={styles.group} role="presentation">
                  <Icon name={m.groupIcon ?? "class"} size={16} />
                  {m.group}
                </div>
              )}
              <div
                id={`member-${request.seq}-${i}`}
                data-index={i}
                role="option"
                aria-selected={selected.has(i)}
                className={clsx(styles.row, selected.has(i) && styles.selected, i === active && styles.active)}
                data-grouped={m.group ? "" : undefined}
                title={m.label + (m.detail ?? "")}
                onClick={(e) => onClickRow(i, e)}
              >
                <Icon name={m.icon} size={16} className={styles.icon} />
                <span className={styles.label}>
                  {m.label}
                  {m.detail && <span className={styles.detail}>{m.detail}</span>}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </Dialog>
  );
}
