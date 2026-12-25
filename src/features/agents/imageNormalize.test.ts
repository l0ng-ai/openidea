import { describe, expect, it, vi } from "vitest";
import type { AgentImage } from "@/bindings";
import { MAX_IMAGE_BYTES } from "./composerModel";
import {
  MAX_IMAGE_DIMENSION,
  base64ByteLength,
  fitImageDimensions,
  normalizeImage,
  type ImageDecoder,
} from "./imageNormalize";

const SMALL_DATA = "AAAA";
const OVERSIZED_DATA = "A".repeat(Math.ceil(((MAX_IMAGE_BYTES + 4096) * 4) / 3));

describe("imageNormalize", () => {
  it("fits oversized dimensions proportionally without upscaling small images", () => {
    expect(fitImageDimensions(800, 600, 2048)).toEqual({ width: 800, height: 600 });
    expect(fitImageDimensions(4096, 2048, 2048)).toEqual({ width: 2048, height: 1024 });
    expect(fitImageDimensions(1500, 3000, 2048)).toEqual({ width: 1024, height: 2048 });
  });

  it("keeps native images within size and dimension limits unchanged", async () => {
    const img: AgentImage = { mimeType: "image/png", data: SMALL_DATA, name: "ok.png", inlineNumber: 2 };
    const encode = vi.fn();
    const decoder: ImageDecoder = async () => ({ width: 1024, height: 768, encode });

    const out = await normalizeImage(img, decoder);
    expect(out).toBe(img);
    expect(encode).not.toHaveBeenCalled();
  });

  it("leaves small GIFs untouched to preserve animation", async () => {
    const gif: AgentImage = { mimeType: "image/gif", data: SMALL_DATA, name: "anim.gif" };
    const decoder = vi.fn();

    expect(await normalizeImage(gif, decoder)).toBe(gif);
    expect(decoder).not.toHaveBeenCalled();
  });

  it("downscales and re-encodes oversized images until they fit within MAX_IMAGE_BYTES", async () => {
    const huge: AgentImage = { mimeType: "image/png", data: OVERSIZED_DATA, name: "huge.png", inlineNumber: 3 };
    const attempts: Array<{ w: number; h: number; mime: string; q: number }> = [];
    const decoder: ImageDecoder = async () => ({
      width: 4000,
      height: 2000,
      encode(w, h, mime, q) {
        attempts.push({ w, h, mime, q });
        // Succeed once quality drops to 0.75 at capped dimensions.
        if (w <= MAX_IMAGE_DIMENSION && q <= 0.75) {
          return `data:${mime};base64,${SMALL_DATA}`;
        }
        return `data:${mime};base64,${OVERSIZED_DATA}`;
      },
    });

    const out = await normalizeImage(huge, decoder);
    expect(out).toEqual({
      mimeType: "image/webp",
      data: SMALL_DATA,
      name: "huge.png",
      inlineNumber: 3,
    });
    expect(attempts[0]).toEqual({ w: 2048, h: 1024, mime: "image/webp", q: 0.88 });
    expect(attempts[1]).toEqual({ w: 2048, h: 1024, mime: "image/webp", q: 0.75 });
    expect(base64ByteLength(out!.data)).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
  });

  it("re-encodes non-native raster formats (e.g. BMP) into a native format", async () => {
    const bmp: AgentImage = { mimeType: "image/bmp", data: SMALL_DATA, name: "scan.bmp" };
    const decoder: ImageDecoder = async () => ({
      width: 640,
      height: 480,
      encode(_w, _h, mime) {
        return mime === "image/jpeg" ? `data:image/jpeg;base64,${SMALL_DATA}` : null;
      },
    });

    const out = await normalizeImage(bmp, decoder);
    expect(out).toEqual({ mimeType: "image/jpeg", data: SMALL_DATA, name: "scan.bmp" });
  });

  it("returns null when an oversized image cannot be compressed under MAX_IMAGE_BYTES", async () => {
    const huge: AgentImage = { mimeType: "image/png", data: OVERSIZED_DATA, name: "uncompressible.png" };
    const decoder: ImageDecoder = async () => ({
      width: 3000,
      height: 3000,
      encode(_w, _h, mime) {
        return `data:${mime};base64,${OVERSIZED_DATA}`;
      },
    });

    expect(await normalizeImage(huge, decoder)).toBeNull();
  });
});
