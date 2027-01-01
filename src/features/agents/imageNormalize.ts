/** Image size/dimension normalization for agent prompt attachments. */
import type { AgentImage } from "@/bindings";
import { MAX_IMAGE_BYTES, imageFromDataUrl } from "./composerModel";

/** Longest edge cap before downscaling raster images for model vision pipelines. */
export const MAX_IMAGE_DIMENSION = 2048;

const NATIVE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const ENCODE_FORMATS = ["image/webp", "image/jpeg"] as const;
const QUALITY_STEPS = [0.88, 0.75, 0.6] as const;
const MAX_SCALE_ROUNDS = 4;

export interface DecodedImage {
  width: number;
  height: number;
  encode(width: number, height: number, mimeType: string, quality: number): string | null;
}

export type ImageDecoder = (image: AgentImage) => Promise<DecodedImage | null>;

/** Approximate decoded byte size of a base64 payload. */
export const base64ByteLength = (data: string) => Math.floor((data.length * 3) / 4);

/** Scales `(width, height)` proportionally so neither edge exceeds `maxEdge`. */
export function fitImageDimensions(
  width: number,
  height: number,
  maxEdge = MAX_IMAGE_DIMENSION,
): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width: 0, height: 0 };
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function browserDecoder(): ImageDecoder | null {
  if (typeof document === "undefined" || typeof Image === "undefined") return null;
  let probe: CanvasRenderingContext2D | null = null;
  let canEncode = false;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    probe = canvas.getContext("2d");
    canEncode =
      !!probe &&
      typeof probe.drawImage === "function" &&
      canvas.toDataURL("image/png").startsWith("data:image/png;base64,");
  } catch {
    return null;
  }
  if (!probe || !canEncode) return null;
  return (image) =>
    new Promise<DecodedImage | null>((resolve) => {
      const el = new Image();
      const timer = setTimeout(() => resolve(null), 5000);
      el.onload = () => {
        clearTimeout(timer);
        const width = el.naturalWidth || el.width;
        const height = el.naturalHeight || el.height;
        if (!width || !height) return resolve(null);
        resolve({
          width,
          height,
          encode(targetW, targetH, mimeType, quality) {
            const canvas = document.createElement("canvas");
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx = canvas.getContext("2d");
            if (!ctx) return null;
            ctx.drawImage(el, 0, 0, targetW, targetH);
            try {
              const url = canvas.toDataURL(mimeType, quality);
              return url.startsWith(`data:${mimeType};base64,`) ? url : null;
            } catch {
              return null;
            }
          },
        });
      };
      el.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      el.src = `data:${image.mimeType};base64,${image.data}`;
    });
}

/**
 * Ensures an attached image uses a provider-native format (`png`/`jpeg`/`gif`/`webp`), fits
 * within `MAX_IMAGE_BYTES`, and stays within `MAX_IMAGE_DIMENSION` by downscaling/re-encoding
 * oversized or non-native raster images instead of rejecting them outright.
 */
export async function normalizeImage(image: AgentImage, decoder?: ImageDecoder): Promise<AgentImage | null> {
  const native = NATIVE_IMAGE_MIMES.has(image.mimeType);
  const fits = base64ByteLength(image.data) <= MAX_IMAGE_BYTES;

  // Keep small GIFs untouched so animations survive intact.
  if (image.mimeType === "image/gif" && fits) return image;

  const decode = decoder ?? browserDecoder();
  if (!decode) return native && fits ? image : null;

  const decoded = await decode(image);
  if (!decoded) return native && fits ? image : null;

  const fitted = fitImageDimensions(decoded.width, decoded.height, MAX_IMAGE_DIMENSION);
  if (native && fits && fitted.width === decoded.width && fitted.height === decoded.height) {
    return image;
  }

  let width = fitted.width;
  let height = fitted.height;
  for (let round = 0; round < MAX_SCALE_ROUNDS; round++) {
    for (const mime of ENCODE_FORMATS) {
      for (const quality of QUALITY_STEPS) {
        const url = decoded.encode(width, height, mime, quality);
        if (!url) continue;
        const candidate = imageFromDataUrl(url, image.name ?? undefined);
        if (candidate && base64ByteLength(candidate.data) <= MAX_IMAGE_BYTES) {
          return image.inlineNumber == null ? candidate : { ...candidate, inlineNumber: image.inlineNumber };
        }
      }
    }
    width = Math.max(1, Math.round(width * 0.75));
    height = Math.max(1, Math.round(height * 0.75));
  }

  return native && fits ? image : null;
}

/** Reads a browser `File` as an `AgentImage` and normalizes format/dimensions/byte size. */
export function normalizeImageFile(file: File, decoder?: ImageDecoder): Promise<AgentImage | null> {
  return new Promise<AgentImage | null>((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve(null);
    reader.onloadend = () => {
      const raw = typeof reader.result === "string" ? imageFromDataUrl(reader.result, file.name || "image") : null;
      if (!raw) return resolve(null);
      void normalizeImage(raw, decoder).then(resolve, () => resolve(null));
    };
    reader.readAsDataURL(file);
  });
}
