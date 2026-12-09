import type { AgentImage } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { computePosition, flip, offset, shift } from "@floating-ui/react-dom";
import clsx from "clsx";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { executeAction } from "@/platform/actions";
import { IconButton, Icon, showContextMenu } from "@/ui";
import { copyImageAction, imageSrc, type CopyImage } from "./imageActions";
import { chipStyles } from "./ReferenceChip";
import styles from "./ImagePreview.module.css";

/**
 * A clicked image thumbnail as a floating card next to it, in the style of the reference chips'
 * hover cards (head: icon, name and a copy button; body: the image). Copy Image also stays on
 * the image's context menu. A pointer down outside, `Esc` or a scroll closes the card.
 */
export function ImagePreview({
  image,
  anchor,
  onClose,
}: {
  image: AgentImage | null;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const tx = useTx();
  /** The image just copied, if any; comparing identities, a new image is never "copied". */
  const [copied, setCopied] = useState<AgentImage | null>(null);
  const card = useRef<HTMLDivElement>(null);
  // The latest `onClose`: a re-render of the session passes a new one, which must not re-run
  // the effect below (it would move focus back to the card).
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    const el = card.current;
    if (!image || !anchor || !el) return;
    let alive = true;
    void computePosition(anchor, el, {
      strategy: "fixed",
      placement: "top-start",
      middleware: [offset(6), flip(), shift({ padding: 8 })],
    }).then(({ x, y }) => {
      if (alive) el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    });
    const down = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (el.contains(target) || anchor.contains(target)) return;
      close.current();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Only the card closes, not the composer or session behind it.
      event.preventDefault();
      event.stopPropagation();
      close.current();
    };
    // Focus moves into the card, so its Copy button is next on Tab, and back to the
    // thumbnail when the card closes while it still had focus.
    el.focus({ preventScroll: true });
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    const scroll = () => close.current();
    document.addEventListener("scroll", scroll, true);
    return () => {
      alive = false;
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("scroll", scroll, true);
      const active = document.activeElement;
      if (!active || active === document.body || el.contains(active)) anchor.focus({ preventScroll: true });
    };
  }, [image, anchor]);
  if (!image || !anchor) return null;
  const target: CopyImage = { image, onCopied: () => setCopied(image) };
  const isCopied = copied === image;
  const name = image.name ?? tx("Image");
  // Portaled to the body like the chips' hover cards: fixed positioning and the card's
  // z-index must not be trapped in an ancestor's stacking context and covered by content.
  return createPortal(
    <div ref={card} className={clsx(chipStyles.card, styles.popup)} role="dialog" aria-label={name} tabIndex={-1}>
      <div className={chipStyles.cardHead}>
        <Icon name="image" size={14} />
        <span className={chipStyles.cardPath}>{name}</span>
        <IconButton
          type="button"
          size="small"
          icon={isCopied ? "check" : "copy"}
          title={tx(isCopied ? "Copied" : "Copy Image")}
          aria-label={tx(isCopied ? "Copied" : "Copy Image")}
          onClick={() => void executeAction(copyImageAction.id, target)}
        />
      </div>
      <img
        className={styles.image}
        src={imageSrc(image)}
        alt={name}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          showContextMenu(event, [{ kind: "action", action: copyImageAction.id, arg: target }]);
        }}
      />
    </div>,
    document.body,
  );
}
