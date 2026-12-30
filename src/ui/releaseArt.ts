/**
 * Deterministic generative release art for the About banner.
 *
 * The build id seeds a small PRNG; the same build always yields the same art and every
 * release gets its own palette, washes, shapes, ribbons and sparkles. No assets to draw.
 */
export const RELEASE_ART_WIDTH = 520;
export const RELEASE_ART_HEIGHT = 160;

export interface ReleaseArtPalette {
  deep: string;
  primary: string;
  secondary: string;
  accent: string;
  light: string;
  white: string;
}

export interface ReleaseArtWash {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  rotation: number;
  color: string;
  opacity: number;
}

export interface ReleaseArtBlob {
  d: string;
  from: string;
  to: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  opacity: number;
  stroke?: { color: string; opacity: number; width: number };
}

export interface ReleaseArtRibbon {
  d: string;
  from: string;
  to: string;
  opacity: number;
  width: number;
  dash?: string;
}

export interface ReleaseArtRing {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  rotation: number;
  color: string;
  opacity: number;
  width: number;
  dash?: string;
}

export interface ReleaseArtShard {
  points: string;
  sides: number;
  fill: string;
  fillOpacity: number;
  stroke: string;
  strokeOpacity: number;
  strokeWidth: number;
  dash?: string;
  linejoin: "miter" | "round";
}

interface ReleaseArtSparkleBase {
  x: number;
  y: number;
  size: number;
  rotation: number;
  opacity: number;
  color: string;
}

export type ReleaseArtSparkle =
  | (ReleaseArtSparkleBase & { kind: "star"; points: number; inner: number; curved: boolean })
  | (ReleaseArtSparkleBase & { kind: "plus"; stretch: number; weight: number })
  | (ReleaseArtSparkleBase & { kind: "dot" })
  | (ReleaseArtSparkleBase & { kind: "ring"; weight: number });

export interface ReleaseArtGrainDot {
  x: number;
  y: number;
  r: number;
  opacity: number;
  color: string;
}

export interface ReleaseArtData {
  seed: number;
  palette: ReleaseArtPalette;
  scrim: string;
  angle: number;
  background: Array<{ offset: number; color: string }>;
  washes: ReleaseArtWash[];
  blobs: ReleaseArtBlob[];
  ribbons: ReleaseArtRibbon[];
  rings: ReleaseArtRing[];
  shards: ReleaseArtShard[];
  sparkles: ReleaseArtSparkle[];
  grain: ReleaseArtGrainDot[];
}

/** The release identity: the CI build id when there is one, else the dev version. */
export function releaseArtSeed(build: { build?: string; version: string } | null): string {
  if (!build) return "openidea";
  const id = build.build && build.build !== "dev" && build.build !== "web" ? build.build : "dev";
  return `${id}:${build.version}`;
}

/** FNV-1a mixed with a final avalanche, so short ids still spread well. */
export function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  h = Math.imul(h, 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fmt(n: number): number {
  return Math.round(n * 100) / 100;
}

function normHue(h: number): number {
  return ((h % 360) + 360) % 360;
}

function hsl(h: number, s: number, l: number): string {
  return `hsl(${Math.round(normHue(h))}, ${Math.round(s)}%, ${Math.round(l)}%)`;
}

function blobPath(
  rng: () => number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  points: number,
  wobble: number,
): string {
  const pts: Array<[number, number]> = [];
  const offset = rng() * Math.PI * 2;
  const angleJitter = 0.08 + rng() * 0.2;
  for (let i = 0; i < points; i++) {
    const a = offset + (i / points) * Math.PI * 2 + (rng() - 0.5) * angleJitter;
    const k = 1 - wobble + rng() * wobble * 2;
    pts.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k]);
  }
  const first = pts[0]!;
  let d = `M ${fmt(first[0])} ${fmt(first[1])}`;
  for (let i = 0; i < points; i++) {
    const p0 = pts[(i - 1 + points) % points]!;
    const p1 = pts[i]!;
    const p2 = pts[(i + 1) % points]!;
    const p3 = pts[(i + 2) % points]!;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C ${fmt(c1x)} ${fmt(c1y)}, ${fmt(c2x)} ${fmt(c2y)}, ${fmt(p2[0])} ${fmt(p2[1])}`;
  }
  return `${d} Z`;
}

export function generateReleaseArt(seed: string): ReleaseArtData {
  const rng = mulberry32(hashSeed(seed));
  const range = (min: number, max: number) => min + rng() * (max - min);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

  const hue = rng() * 360;
  const direction = rng() < 0.5 ? 1 : -1;
  const palette: ReleaseArtPalette = {
    deep: hsl(hue, 62, 14),
    primary: hsl(hue + direction * range(22, 56), 90, 51),
    secondary: hsl(hue - direction * range(18, 52), 88, 54),
    accent: hsl(hue + direction * range(120, 195), 94, 62),
    light: hsl(hue + direction * range(22, 56), 96, 88),
    white: "hsl(0, 0%, 100%)",
  };
  const scrim = hsl(hue, 48, 5);
  const angle = range(105, 165);
  const background = [
    { offset: 0, color: palette.deep },
    { offset: fmt(range(0.32, 0.44)), color: palette.primary },
    { offset: fmt(range(0.7, 0.82)), color: palette.secondary },
    { offset: 1, color: palette.accent },
  ];

  const washColors = [palette.primary, palette.secondary, palette.accent, palette.light, palette.accent];
  const washes: ReleaseArtWash[] = [];
  const washCount = 4 + Math.floor(rng() * 3);
  for (let i = 0; i < washCount; i++) {
    const focal = i === 0;
    const rx = focal ? range(125, 215) : range(55, 175);
    washes.push({
      cx: focal ? range(300, 490) : range(-30, 550),
      cy: focal ? range(10, 150) : range(-30, 190),
      rx,
      ry: rx * range(0.45, 1.25),
      rotation: range(0, 180),
      color: focal ? pick([palette.accent, palette.light, palette.primary]) : pick(washColors),
      opacity: focal ? range(0.52, 0.82) : range(0.32, 0.72),
    });
  }

  const blobSpecs = [
    { cx: range(320, 470), cy: range(40, 130), rx: range(110, 180), ry: range(55, 105) },
    { cx: range(60, 200), cy: range(80, 180), rx: range(85, 150), ry: range(50, 95) },
    { cx: range(200, 380), cy: range(-20, 50), rx: range(70, 125), ry: range(38, 73) },
    { cx: range(280, 470), cy: range(90, 185), rx: range(70, 130), ry: range(40, 80) },
  ].slice(0, 2 + Math.floor(rng() * 3));
  const blobs: ReleaseArtBlob[] = blobSpecs.map((spec) => {
    const gradAngle = rng() * Math.PI * 2;
    const gx = Math.cos(gradAngle) * 0.5;
    const gy = Math.sin(gradAngle) * 0.5;
    return {
      d: blobPath(rng, spec.cx, spec.cy, spec.rx, spec.ry, 6 + Math.floor(rng() * 5), range(0.1, 0.34)),
      from: pick([palette.accent, palette.primary, palette.secondary, palette.light]),
      to: pick([palette.secondary, palette.light, palette.primary, palette.accent]),
      x1: fmt(0.5 - gx),
      y1: fmt(0.5 - gy),
      x2: fmt(0.5 + gx),
      y2: fmt(0.5 + gy),
      opacity: range(0.62, 0.88),
      stroke:
        rng() < 0.65
          ? { color: pick([palette.light, palette.accent]), opacity: range(0.25, 0.55), width: range(0.8, 2.2) }
          : undefined,
    };
  });

  const ribbons: ReleaseArtRibbon[] = [];
  const ribbonCount = 2 + Math.floor(rng() * 2);
  for (let i = 0; i < ribbonCount; i++) {
    const thick = i === 0;
    const d = `M -30 ${fmt(range(20, 140))} C ${fmt(range(120, 240))} ${fmt(range(-20, 180))}, ${fmt(
      range(300, 440),
    )} ${fmt(range(-20, 180))}, 550 ${fmt(range(20, 140))}`;
    ribbons.push({
      d,
      from: pick([palette.light, palette.accent, palette.secondary]),
      to: pick([palette.primary, palette.accent, palette.light]),
      opacity: thick ? range(0.32, 0.56) : range(0.34, 0.64),
      width: thick ? range(9, 26) : rng() < 0.25 ? range(4, 8) : range(1, 3.4),
      dash: !thick && rng() < 0.35 ? pick(["2 5", "6 4", "1 6"]) : undefined,
    });
  }

  const ringColors = [palette.light, palette.accent, palette.secondary];
  const ringDashes = ["2 5", "1 4", "7 4", "10 3 2 3", "4 3"];
  const rings: ReleaseArtRing[] = [];
  const ringCount = 1 + Math.floor(rng() * 3);
  for (let i = 0; i < ringCount; i++) {
    const rx = range(22, 78);
    rings.push({
      cx: range(70, 460),
      cy: range(10, 150),
      rx,
      ry: rx * range(0.55, 1.1),
      rotation: range(0, 180),
      color: pick(ringColors),
      opacity: range(0.22, 0.56),
      width: range(0.8, 2.6),
      dash: rng() < 0.55 ? pick(ringDashes) : undefined,
    });
  }

  const shardColors = [palette.light, palette.accent, palette.secondary, palette.primary];
  const shards: ReleaseArtShard[] = [];
  const shardCount = 3 + Math.floor(rng() * 3);
  for (let i = 0; i < shardCount; i++) {
    const cx = range(60, 460);
    const cy = range(20, 140);
    const size = range(11, 36);
    const rot = rng() * Math.PI * 2;
    const sides = pick([3, 3, 3, 4, 4, 5, 6]);
    const regular = rng() < 0.22;
    const wobble = range(0.12, 0.34);
    const points: string[] = [];
    for (let k = 0; k < sides; k++) {
      const a = rot + (k / sides) * Math.PI * 2;
      const rr = size * (regular ? 1 : 1 - wobble + rng() * wobble * 2);
      points.push(`${fmt(cx + Math.cos(a) * rr)},${fmt(cy + Math.sin(a) * rr)}`);
    }
    const style = pick(["fill", "fill", "filled", "outline", "dashed"]);
    shards.push({
      points: points.join(" "),
      sides,
      fill: pick(shardColors),
      fillOpacity: style === "outline" ? 0 : style === "fill" ? range(0.16, 0.4) : range(0.2, 0.46),
      stroke: pick([palette.light, palette.accent, palette.white]),
      strokeOpacity: style === "fill" ? 0 : range(0.32, 0.78),
      strokeWidth: range(0.8, 2.2),
      dash: style === "dashed" ? pick(["3 4", "6 3", "2 5", "10 4 2 4"]) : undefined,
      linejoin: rng() < 0.5 ? "round" : "miter",
    });
  }

  const sparkles: ReleaseArtSparkle[] = [];
  const starCount = 8 + Math.floor(rng() * 7);
  for (let i = 0; i < starCount; i++) {
    const points = pick([4, 4, 4, 5, 5, 6, 7]);
    const curved = points === 4 && rng() < 0.65;
    const inner = curved ? range(0.14, 0.36) : points === 4 ? range(0.34, 0.55) : range(0.36, 0.56);
    sparkles.push({
      kind: "star",
      x: range(8, RELEASE_ART_WIDTH - 8),
      y: range(8, RELEASE_ART_HEIGHT - 8),
      size: 2.2 + rng() * rng() * 6.2,
      rotation: curved ? range(-18, 18) : range(0, 360 / points),
      opacity: range(0.45, 0.95),
      color: rng() < 0.75 ? palette.white : palette.light,
      points,
      inner,
      curved,
    });
  }
  const plusCount = 5 + Math.floor(rng() * 5);
  for (let i = 0; i < plusCount; i++) {
    sparkles.push({
      kind: "plus",
      x: range(8, RELEASE_ART_WIDTH - 8),
      y: range(8, RELEASE_ART_HEIGHT - 8),
      size: range(1.8, 5),
      rotation: range(-45, 45),
      opacity: range(0.3, 0.75),
      color: rng() < 0.8 ? palette.white : palette.light,
      stretch: range(0.55, 1),
      weight: range(0.2, 0.42),
    });
  }
  const ringSparkleCount = 3 + Math.floor(rng() * 5);
  for (let i = 0; i < ringSparkleCount; i++) {
    sparkles.push({
      kind: "ring",
      x: range(8, RELEASE_ART_WIDTH - 8),
      y: range(8, RELEASE_ART_HEIGHT - 8),
      size: range(1.4, 4.6),
      rotation: 0,
      opacity: range(0.25, 0.7),
      color: pick([palette.white, palette.light, palette.accent]),
      weight: range(0.16, 0.34),
    });
  }
  const dotCount = 30 + Math.floor(rng() * 26);
  for (let i = 0; i < dotCount; i++) {
    sparkles.push({
      kind: "dot",
      x: range(4, RELEASE_ART_WIDTH - 4),
      y: range(4, RELEASE_ART_HEIGHT - 4),
      size: range(0.4, 2.4),
      rotation: 0,
      opacity: range(0.25, 0.85),
      color: pick([palette.white, palette.light, palette.accent]),
    });
  }

  const grain: ReleaseArtGrainDot[] = [];
  const grainCount = 36 + Math.floor(rng() * 21);
  for (let i = 0; i < grainCount; i++) {
    grain.push({
      x: range(0, 104),
      y: range(0, 104),
      r: range(0.25, 0.8),
      opacity: range(0.08, 0.3),
      color: rng() < 0.55 ? palette.white : palette.deep,
    });
  }

  return {
    seed: hashSeed(seed),
    palette,
    scrim,
    angle,
    background,
    washes,
    blobs,
    ribbons,
    rings,
    shards,
    sparkles,
    grain,
  };
}
