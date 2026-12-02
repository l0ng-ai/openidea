import { expect, it } from "vitest";
import type { AgentImage } from "@/bindings";
import { imagePlaceholders, imagesInPromptOrder, prependImagePrompt, retainedImages } from "./composerImages";

const image = (number?: number): AgentImage => ({
  mimeType: "image/png",
  data: "AAA",
  name: number == null ? null : String(number),
  inlineNumber: number,
});

it("maps UTF-16 label ranges, removes deleted attachments and sends the remaining images in order", () => {
  const first = image(1);
  const second = image(2);
  const removed = image(3);
  const legacy = image();
  const images = [first, second, removed, legacy];
  const text = "😀[Image #2] then [Image #1] and [Image #2]";
  expect(imagePlaceholders(text, images)).toEqual([
    { from: 2, to: 12, image: second },
    { from: 18, to: 28, image: first },
  ]);
  expect(retainedImages(text, images)).toEqual([first, second, legacy]);
  expect(imagesInPromptOrder(text, images)).toEqual([second, first, legacy]);
});

it("restores queued labels without changing those already in the live draft", () => {
  const current = { text: "New [Image #1]", images: [image(1)], imageSequence: 3 };
  const previous = { text: "Earlier [Image #1]", images: [image(1)] };
  const result = prependImagePrompt(current, previous);
  expect(result.text).toBe("Earlier [Image #4]\nNew [Image #1]");
  expect(result.images.map((item) => item.inlineNumber)).toEqual([4, 1]);
});
