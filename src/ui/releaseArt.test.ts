import { describe, expect, it } from "vitest";
import { generateReleaseArt, hashSeed, RELEASE_ART_HEIGHT, RELEASE_ART_WIDTH } from "./releaseArt";
import { releaseArtSeed } from "./releaseArtSeed";

const BUILD_A = "99fed337097be4a73edf4b25b7280c8b8c3fc14c";
const BUILD_B = "2e85c8a3e1234567890abcdef1234567890abcdef";

describe("release art", () => {
  it("uses the build id for released builds and the version for dev", () => {
    expect(releaseArtSeed({ build: BUILD_A, version: "0.1.64" })).toBe(`${BUILD_A}:0.1.64`);
    expect(releaseArtSeed({ build: "dev", version: "0.1.64" })).toBe("dev:0.1.64");
    expect(releaseArtSeed({ build: "web", version: "0.1.64" })).toBe("dev:0.1.64");
    expect(releaseArtSeed(null)).toBe("openidea");
  });

  it("is deterministic for a build and different for another", () => {
    const seed = releaseArtSeed({ build: BUILD_A, version: "0.1.64" });
    const a = generateReleaseArt(seed);
    const b = generateReleaseArt(seed);
    const c = generateReleaseArt(releaseArtSeed({ build: BUILD_B, version: "0.1.64" }));
    expect(a).toEqual(b);
    expect(a.seed).toBe(2436983465);
    expect(a.seed).not.toBe(c.seed);
    expect(a.palette).not.toEqual(c.palette);
    expect(hashSeed(BUILD_A)).not.toBe(hashSeed(BUILD_B));
  });

  it("produces washes, shapes, gradients, grain and sparkles", () => {
    const art = generateReleaseArt(releaseArtSeed({ build: BUILD_A, version: "0.1.64" }));
    expect(art.background.length).toBeGreaterThanOrEqual(3);
    expect(art.washes.length).toBeGreaterThanOrEqual(4);
    expect(art.washes.length).toBeLessThanOrEqual(6);
    expect(art.blobs.length).toBeGreaterThanOrEqual(2);
    expect(art.blobs.length).toBeLessThanOrEqual(4);
    expect(art.ribbons.length).toBeGreaterThanOrEqual(2);
    expect(art.ribbons.length).toBeLessThanOrEqual(3);
    expect(art.rings.length).toBeGreaterThanOrEqual(1);
    expect(art.rings.length).toBeLessThanOrEqual(3);
    expect(art.shards.length).toBeGreaterThanOrEqual(3);
    expect(art.shards.length).toBeLessThanOrEqual(5);
    expect(art.grain.length).toBeGreaterThanOrEqual(36);
    expect(art.grain.length).toBeLessThanOrEqual(56);
    expect(art.sparkles.some((s) => s.kind === "star")).toBe(true);
    expect(art.sparkles.some((s) => s.kind === "plus")).toBe(true);
    expect(art.sparkles.some((s) => s.kind === "ring")).toBe(true);
    expect(art.sparkles.some((s) => s.kind === "dot")).toBe(true);
    for (const s of art.sparkles) {
      if (s.kind === "star") {
        expect(s.points).toBeGreaterThanOrEqual(4);
        expect(s.points).toBeLessThanOrEqual(7);
        expect(s.inner).toBeGreaterThan(0);
        expect(s.inner).toBeLessThan(0.6);
        if (s.curved) expect(s.points).toBe(4);
      } else if (s.kind === "plus") {
        expect(s.stretch).toBeGreaterThan(0);
        expect(s.weight).toBeGreaterThan(0);
      } else if (s.kind === "ring") {
        expect(s.weight).toBeGreaterThan(0);
      }
    }
    for (const s of art.shards) {
      expect(s.sides).toBeGreaterThanOrEqual(3);
      expect(s.sides).toBeLessThanOrEqual(6);
      expect(s.fillOpacity).toBeGreaterThanOrEqual(0);
      expect(s.fillOpacity).toBeLessThanOrEqual(1);
      expect(s.strokeOpacity).toBeGreaterThanOrEqual(0);
      expect(s.strokeOpacity).toBeLessThanOrEqual(1);
    }
    expect(art.blobs.every((b) => b.d.startsWith("M ") && b.d.endsWith(" Z"))).toBe(true);
    expect(
      art.sparkles.every((s) => s.x >= 0 && s.x <= RELEASE_ART_WIDTH && s.y >= 0 && s.y <= RELEASE_ART_HEIGHT),
    ).toBe(true);
    expect(JSON.stringify(art)).not.toMatch(/NaN|undefined/);
  });

  it("keeps the sparkles off the title and the version", () => {
    for (let i = 0; i < 40; i++) {
      const { sparkles } = generateReleaseArt(`text-${i}:0.1.64`);
      expect(sparkles.length).toBeGreaterThan(20);
      expect(sparkles.filter((s) => s.x > 70 && s.x < 260 && s.y > 45 && s.y < 115)).toEqual([]);
    }
  });

  it("varies sparkle shapes and shard styles across builds", () => {
    const starPoints = new Set<number>();
    const curvedStars = new Set<boolean>();
    const shardSides = new Set<number>();
    const shardStyles = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const art = generateReleaseArt(`variety-${i}:0.1.64`);
      for (const s of art.sparkles) {
        if (s.kind !== "star") continue;
        starPoints.add(s.points);
        curvedStars.add(s.curved);
      }
      for (const s of art.shards) {
        shardSides.add(s.sides);
        shardStyles.add(`${s.fillOpacity > 0}:${s.strokeOpacity > 0}:${s.dash !== undefined}`);
      }
    }
    expect(starPoints.size).toBeGreaterThan(1);
    expect(curvedStars.size).toBeGreaterThan(1);
    expect(shardSides.size).toBeGreaterThan(1);
    expect(shardStyles.size).toBeGreaterThan(1);
  });
});
