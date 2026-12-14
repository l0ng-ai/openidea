import type { AgentImage } from "@/bindings";

const INLINE_IMAGE = /\[Image #([1-9]\d*)\]/g;

// Keep the original bytes available to the pending thumbnail without adding File to the IPC payload.
export const composerImageFiles = new WeakMap<AgentImage, File>();
export const LARGE_IMAGE_BASE64_LENGTH = 256 * 1024;

export function withImageNumber(image: AgentImage, inlineNumber: number) {
  const numbered = { ...image, inlineNumber };
  const file = composerImageFiles.get(image);
  if (file) composerImageFiles.set(numbered, file);
  return numbered;
}

export const imageLabel = (number: number) => "[Image #" + number + "]";

/** The first matching label of each attachment, in document order. Other text is literal. */
export function imagePlaceholders(text: string, images: AgentImage[]) {
  const byNumber = new Map(
    images.filter((image) => image.inlineNumber != null).map((image) => [image.inlineNumber, image]),
  );
  if (!byNumber.size) return [];
  return [...text.matchAll(INLINE_IMAGE)].flatMap((match) => {
    const number = Number(match[1]);
    const image = byNumber.get(number);
    if (!image) return [];
    byNumber.delete(number);
    return [{ from: match.index, to: match.index + match[0].length, image }];
  });
}

export function retainedImages(text: string, images: AgentImage[]): AgentImage[] {
  const placed = new Set(imagePlaceholders(text, images).map(({ image }) => image));
  const keep = (image: AgentImage) => image.inlineNumber == null || placed.has(image);
  return images.every(keep) ? images : images.filter(keep);
}

export function imagesInPromptOrder(text: string, images: AgentImage[]): AgentImage[] {
  return [
    ...imagePlaceholders(text, images).map(({ image }) => image),
    ...images.filter((image) => image.inlineNumber == null),
  ];
}

export function highestImageNumber(images: AgentImage[], previous = 0): number {
  return images.reduce((number, image) => Math.max(number, image.inlineNumber ?? 0), previous);
}

/** Takes back a message above a live draft, keeping the live draft's image labels. */
export function prependImagePrompt(
  current: { text: string; images: AgentImage[]; imageSequence?: number },
  previous: { text: string; images: AgentImage[] },
) {
  let number = highestImageNumber(previous.images, highestImageNumber(current.images, current.imageSequence));
  const renumbered = new Map<number, number>();
  let text = previous.text.replace(INLINE_IMAGE, (label: string, digits: string) => {
    const old = Number(digits);
    if (!current.text.includes(label) || !previous.images.some((image) => image.inlineNumber === old)) return label;
    let next = renumbered.get(old);
    if (next === undefined) {
      do {
        next = ++number;
      } while (current.text.includes(imageLabel(next)) || previous.text.includes(imageLabel(next)));
      renumbered.set(old, next);
    }
    return imageLabel(next);
  });
  if (current.text) text += "\n" + current.text;
  const images = previous.images.map((image) => {
    const inlineNumber = image.inlineNumber == null ? undefined : renumbered.get(image.inlineNumber);
    return inlineNumber === undefined ? image : withImageNumber(image, inlineNumber);
  });
  return { text, images: [...images, ...current.images] };
}
