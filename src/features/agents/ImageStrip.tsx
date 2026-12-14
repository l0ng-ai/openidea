import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AgentImage } from "@/bindings";
import { fromBase64 } from "@/platform/base64";
import { useTx } from "@/platform/i18n";
import { isMacHost } from "@/platform/keymap";
import { Icon, IconButton, showContextMenu } from "@/ui";
import { composerImageFiles, LARGE_IMAGE_BASE64_LENGTH } from "./composerImages";
import { loadThumbnail, mobileImage } from "./mobileImages";
import { ImagePreview } from "./ImagePreview";
import { copyImageAction, imageSrc } from "./imageActions";
import styles from "./Session.module.css";

/** Image thumbnails; a click opens the full image, `onRemove` adds a remove button to each. */
export function ImageStrip({ images, onRemove }: { images: AgentImage[]; onRemove?: (index: number) => void }) {
  const tx = useTx();
  const [open, setOpen] = useState<AgentImage | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (images.length === 0) return null;
  return (
    <div className={styles.images}>
      {images.map((img, i) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key -- identical images can repeat; position is the identity
          key={i}
          className={styles.imageItem}
        >
          <button
            type="button"
            className={styles.imageButton}
            title={img.name ?? undefined}
            onClick={(event) => {
              if (event.ctrlKey && isMacHost()) return;
              setAnchor(event.currentTarget);
              setOpen(img);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              showContextMenu(event, [{ kind: "action", action: copyImageAction.id, arg: { image: img } }]);
            }}
          >
            <Thumbnail image={img} alt={img.name ?? tx("Image")} />
          </button>
          {onRemove && (
            <IconButton
              type="button"
              className={styles.removeImage}
              aria-label={tx("Remove Image")}
              onClick={() => onRemove(i)}
              icon="close"
              size="small"
            />
          )}
        </span>
      ))}
      <ImagePreview image={open} anchor={anchor} onClose={() => setOpen(null)} />
    </div>
  );
}

function Thumbnail({ image, alt }: { image: AgentImage; alt: string }) {
  const ref = mobileImage(image);
  if (ref) return <MobileThumbnail key={ref.hash} attachment={ref} alt={alt} />;
  if (image.data.length < LARGE_IMAGE_BASE64_LENGTH)
    return <img className={styles.image} src={imageSrc(image)} alt={alt} />;
  return <LargeThumbnail image={image} alt={alt} />;
}

// Avoid passing a multi-megabyte src through React on every render of the message.
function LargeThumbnail({ image, alt }: { image: AgentImage; alt: string }) {
  const element = useRef<HTMLImageElement>(null);
  const { data, mimeType } = image;
  const file = composerImageFiles.get(image);
  useLayoutEffect(() => {
    const img = element.current!;
    let url: string;
    try {
      const decode = (Uint8Array as typeof Uint8Array & { fromBase64?: typeof fromBase64 }).fromBase64 ?? fromBase64;
      const blob = file ?? new Blob([decode(data) as Uint8Array<ArrayBuffer>], { type: mimeType });
      url = URL.createObjectURL(blob);
    } catch {
      img.src = imageSrc({ data, mimeType, name: null });
      return;
    }
    img.src = url;
    return () => URL.revokeObjectURL(url);
  }, [data, mimeType, file]);
  return <img ref={element} className={styles.image} alt={alt} />;
}

function MobileThumbnail({
  attachment,
  alt,
}: {
  attachment: NonNullable<ReturnType<typeof mobileImage>>;
  alt: string;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const el = box.current!;
    if (typeof IntersectionObserver === "undefined") return loadThumbnail(attachment, setSrc);
    let cancel: (() => void) | undefined;
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (record.isIntersecting) {
            cancel ??= loadThumbnail(attachment, setSrc);
          } else {
            cancel?.();
            cancel = undefined;
            setSrc(null);
          }
        }
      },
      { root: el.closest(`.${styles.stream}`), rootMargin: "320px 0px" },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      cancel?.();
    };
  }, [attachment]);
  const ratio = attachment.width && attachment.height ? attachment.width / attachment.height : 1;
  return (
    <span
      ref={box}
      className={styles.mobileThumbnail}
      style={{ aspectRatio: ratio, width: Math.min(240, 160 * ratio) }}
    >
      {src ? <img src={src} alt={alt} decoding="async" /> : <Icon name="image" label={alt} />}
    </span>
  );
}
