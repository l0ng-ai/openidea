import type { Rgba } from "@/ui/colorPickerValues";

/** The image drawn at its natural size, for reading pixels or encoding it again. */
function drawn(img: HTMLImageElement): CanvasRenderingContext2D {
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Cannot draw the image");
  context.drawImage(img, 0, 0, canvas.width, canvas.height);
  return context;
}

/** The shown image as PNG, the format the clipboard accepts. */
export function imagePng(img: HTMLImageElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      drawn(img).canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Cannot convert the image to PNG"));
      }, "image/png");
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** The colour of the image pixel at (`x`, `y`) in natural-size coordinates; null outside the image. */
export function pixelAt(img: HTMLImageElement, x: number, y: number): Rgba | null {
  const px = Math.floor(x);
  const py = Math.floor(y);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (px < 0 || py < 0 || px >= w || py >= h) return null;
  try {
    const [r, g, b, a] = drawn(img).getImageData(px, py, 1, 1).data;
    return [r!, g!, b!, Math.round((a! / 255) * 100) / 100];
  } catch {
    return null;
  }
}
