import { expect, it } from "vitest";
import { render } from "@testing-library/react";
import { ReleaseArt } from "./ReleaseArtView";
import { releaseArtSeed } from "./releaseArtSeed";

it("keeps ids unique per instance and wires every paint reference", () => {
  const seed = releaseArtSeed({ build: "99fed337097be4a73edf4b25b7280c8b8c3fc14c", version: "0.1.64" });
  const { container } = render(
    <>
      <ReleaseArt seed={seed} />
      <ReleaseArt seed={seed} />
    </>,
  );
  const svgs = [...container.querySelectorAll("svg")];
  expect(svgs).toHaveLength(2);
  const ids = [...container.querySelectorAll("[id]")].map((el) => el.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const svg of svgs) {
    expect(svg).toHaveAttribute("aria-hidden", "true");
    for (const el of svg.querySelectorAll("*")) {
      for (const attr of ["fill", "stroke"]) {
        for (const match of (el.getAttribute(attr) ?? "").matchAll(/url\(#([^)]+)\)/g)) {
          expect(svg.querySelector(`[id="${match[1]}"]`)).not.toBeNull();
        }
      }
    }
  }
});
