/** The button of a narrow toolbar whose menu holds the actions that do not fit. */
import { useRef, useState } from "react";
import { tx } from "@/platform/i18n";
import { IconButton, Menu, type MenuItem } from "@/ui";

export function MoreActions({ items, className }: { items: MenuItem[]; className?: string }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton
        ref={anchor}
        className={className}
        icon="more"
        title="More Actions"
        size="small"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      />
      <Menu
        anchor={anchor}
        open={open}
        onClose={() => setOpen(false)}
        placement="bottom-end"
        aria-label={tx("More Actions")}
        items={items}
      />
    </>
  );
}
