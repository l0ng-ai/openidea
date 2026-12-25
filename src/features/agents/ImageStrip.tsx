import { useEffect, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import type { AgentImage } from "@/bindings";
import { fromBase64 } from "@/platform/base64";
import { formatMessage, useTx } from "@/platform/i18n";
import { isMacHost } from "@/platform/keymap";
import { Icon, IconButton, showContextMenu } from "@/ui";
import { composerImageFiles, LARGE_IMAGE_BASE64_LENGTH } from "./composerImages";
import { evictThumbnail, loadThumbnail, mobileImage, onThumbnailRetry } from "./mobileImages";
import { ImagePreview } from "./ImagePreview";
import { copyImageAction, imageSrc } from "./imageActions";
import styles from "./Session.module.css";

/** Image thumbnails; a click opens the full image, `onRemove` adds a remove button to each. */
export function ImageStrip({ images, onRemove }: { images: AgentImage[]; onRemove?: (index: number) => void }) {
  const tx = useTx();
  const [open, setOpen] = useState<AgentImage | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (images.length === 0) return null;
  const openPreview = (img: AgentImage, target: HTMLElement) => {
    setAnchor(target);
    setOpen(img);
  };
  return (
    <div className={styles.images}>
      {images.map((img, i) => {
        const ref = mobileImage(img);
        const alt = img.name ?? tx("Image");
        return (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- identical images can repeat; position is the identity
            key={i}
            className={styles.imageItem}
          >
            {ref ? (
              <MobileThumbnailButton key={ref.hash} image={img} attachment={ref} alt={alt} onOpen={openPreview} />
            ) : (
              <button
                type="button"
                className={styles.imageButton}
                title={img.name ?? undefined}
                onClick={(event) => {
                  if (event.ctrlKey && isMacHost()) return;
                  openPreview(img, event.currentTarget);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  showContextMenu(event, [{ kind: "action", action: copyImageAction.id, arg: { image: img } }]);
                }}
              >
                <InlineThumbnail image={img} alt={alt} />
              </button>
            )}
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
        );
      })}
      <ImagePreview image={open} anchor={anchor} onClose={() => setOpen(null)} />
    </div>
  );
}

function InlineThumbnail({ image, alt }: { image: AgentImage; alt: string }) {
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

type ThumbnailState =
  | { status: "loading" }
  | { status: "loaded"; src: string }
  | { status: "error"; retryable: boolean; error: string | null };

const MIN_LABEL_WIDTH_PX = 56;

function MobileThumbnailButton({
  image,
  attachment,
  alt,
  onOpen,
}: {
  image: AgentImage;
  attachment: NonNullable<ReturnType<typeof mobileImage>>;
  alt: string;
  onOpen: (image: AgentImage, anchor: HTMLElement) => void;
}) {
  const tx = useTx();
  const box = useRef<HTMLSpanElement>(null);
  const [state, setState] = useState<ThumbnailState>({ status: "loading" });
  const actions = useRef<{ retry: () => void; markBroken: () => void } | null>(null);
  useEffect(() => {
    const el = box.current!;
    let near = false;
    let loaded = false;
    let failedRetryable = false;
    let cancel: (() => void) | undefined;

    const begin = () => {
      if (!near || cancel || loaded) return;
      failedRetryable = false;
      setState((prev) => (prev.status === "loading" ? prev : { status: "loading" }));
      let settled = false;
      const stop = loadThumbnail(attachment, (result) => {
        settled = true;
        cancel = undefined;
        if (result.status === "loaded") {
          loaded = true;
          failedRetryable = false;
          setState({ status: "loaded", src: result.src });
        } else {
          loaded = false;
          failedRetryable = result.retryable;
          setState({ status: "error", retryable: result.retryable, error: result.error });
        }
      });
      if (!settled) cancel = stop;
    };

    const retry = () => {
      if (!near || cancel || loaded || !failedRetryable) return;
      begin();
    };

    const markBroken = () => {
      loaded = false;
      failedRetryable = true;
      evictThumbnail(attachment);
      setState({ status: "error", retryable: true, error: null });
    };

    actions.current = { retry, markBroken };
    const stopRetry = onThumbnailRetry(retry);

    if (typeof IntersectionObserver === "undefined") {
      near = true;
      begin();
      return () => {
        actions.current = null;
        stopRetry();
        cancel?.();
      };
    }

    const observer = new IntersectionObserver(
      (records) => {
        const last = records[records.length - 1];
        if (!last) return;
        if (last.isIntersecting) {
          if (near) return;
          near = true;
          begin();
        } else {
          near = false;
          loaded = false;
          failedRetryable = false;
          cancel?.();
          cancel = undefined;
          setState((prev) => (prev.status === "loading" ? prev : { status: "loading" }));
        }
      },
      { root: el.closest(`.${styles.stream}`), rootMargin: "320px 0px" },
    );
    observer.observe(el);
    return () => {
      actions.current = null;
      stopRetry();
      observer.disconnect();
      cancel?.();
    };
  }, [attachment]);

  const ratio = attachment.width && attachment.height ? attachment.width / attachment.height : 1;
  const width = Math.min(240, 160 * ratio);
  const canRetry = state.status === "error" && state.retryable;
  const retryLabel = formatMessage(tx("Retry loading {name}"), { name: alt });
  const title = canRetry
    ? state.error
      ? formatMessage(tx("Cannot load the image: {error}"), { error: state.error })
      : retryLabel
    : (image.name ?? undefined);

  return (
    <button
      type="button"
      className={clsx(styles.imageButton, canRetry && styles.imageButtonRetry)}
      title={title}
      aria-label={canRetry ? retryLabel : undefined}
      onClick={(event) => {
        if (event.ctrlKey && isMacHost()) return;
        if (canRetry) {
          actions.current?.retry();
          return;
        }
        onOpen(image, event.currentTarget);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        showContextMenu(event, [{ kind: "action", action: copyImageAction.id, arg: { image } }]);
      }}
    >
      <span
        ref={box}
        className={clsx(styles.mobileThumbnail, canRetry && styles.mobileThumbnailError)}
        data-thumbnail-state={state.status}
        style={{ aspectRatio: ratio, width }}
      >
        {state.status === "loaded" ? (
          <img src={state.src} alt={alt} decoding="async" onError={() => actions.current?.markBroken()} />
        ) : canRetry ? (
          <span className={styles.mobileThumbnailRetry}>
            <Icon name="refresh" size={16} />
            {width >= MIN_LABEL_WIDTH_PX && <span className={styles.mobileThumbnailRetryLabel}>{tx("Retry")}</span>}
          </span>
        ) : (
          <Icon name="image" label={alt} />
        )}
      </span>
    </button>
  );
}
