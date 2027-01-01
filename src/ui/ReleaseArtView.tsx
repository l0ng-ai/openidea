import { useId, useMemo } from "react";
import {
  generateReleaseArt,
  RELEASE_ART_HEIGHT as H,
  RELEASE_ART_WIDTH as W,
  type ReleaseArtSparkle,
} from "./releaseArt";

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function curvedStarPath(r: number, inner: number): string {
  const k = r * inner;
  return `M 0 ${-r} Q ${k} ${-k} ${r} 0 Q ${k} ${k} 0 ${r} Q ${-k} ${k} ${-r} 0 Q ${-k} ${-k} 0 ${-r} Z`;
}

function polygonStarPath(r: number, points: number, inner: number): string {
  const total = points * 2;
  const coords: string[] = [];
  for (let i = 0; i < total; i++) {
    const radius = i % 2 === 0 ? r : r * inner;
    const a = (i / total) * Math.PI * 2 - Math.PI / 2;
    coords.push(`${round(radius * Math.cos(a))} ${round(radius * Math.sin(a))}`);
  }
  return `M ${coords.join(" L ")} Z`;
}

function Sparkle({ sparkle: s }: { sparkle: ReleaseArtSparkle }) {
  if (s.kind === "star") {
    const d = s.curved && s.points === 4 ? curvedStarPath(s.size, s.inner) : polygonStarPath(s.size, s.points, s.inner);
    return (
      <path d={d} transform={`translate(${s.x} ${s.y}) rotate(${s.rotation})`} fill={s.color} opacity={s.opacity} />
    );
  }
  if (s.kind === "plus") {
    const half = s.size * s.stretch;
    return (
      <path
        d={`M ${-half} 0 H ${half} M 0 ${-s.size} V ${s.size}`}
        transform={`translate(${s.x} ${s.y}) rotate(${s.rotation})`}
        fill="none"
        stroke={s.color}
        strokeWidth={Math.max(0.6, s.size * s.weight)}
        strokeLinecap="round"
        opacity={s.opacity}
      />
    );
  }
  if (s.kind === "ring") {
    return (
      <circle
        cx={s.x}
        cy={s.y}
        r={s.size}
        fill="none"
        stroke={s.color}
        strokeWidth={Math.max(0.5, s.size * s.weight)}
        opacity={s.opacity}
      />
    );
  }
  return <circle cx={s.x} cy={s.y} r={s.size} fill={s.color} opacity={s.opacity} />;
}

/** The About banner artwork for one build: generated from its build id, same every time. */
export function ReleaseArt({ seed, className }: { seed: string; className?: string }) {
  const art = useMemo(() => generateReleaseArt(seed), [seed]);
  const id = `release-art-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const rad = (art.angle * Math.PI) / 180;
  const cx = W / 2;
  const cy = H / 2;
  const dx = Math.cos(rad) * W * 0.62;
  const dy = Math.sin(rad) * H * 0.62;

  return (
    <svg
      className={className}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMinYMid slice"
      aria-hidden="true"
      focusable="false"
      data-release-art=""
    >
      <defs>
        <linearGradient
          id={`${id}-bg`}
          gradientUnits="userSpaceOnUse"
          x1={cx - dx}
          y1={cy - dy}
          x2={cx + dx}
          y2={cy + dy}
        >
          {art.background.map((stop) => (
            <stop key={stop.offset} offset={stop.offset} stopColor={stop.color} />
          ))}
        </linearGradient>
        {art.washes.map((w, i) => (
          <radialGradient key={`${w.cx}:${w.cy}:${w.color}`} id={`${id}-w${i}`}>
            <stop offset="0" stopColor={w.color} stopOpacity={1} />
            <stop offset="0.5" stopColor={w.color} stopOpacity={0.48} />
            <stop offset="1" stopColor={w.color} stopOpacity={0} />
          </radialGradient>
        ))}
        {art.blobs.map((b, i) => (
          <linearGradient key={`${b.d}:${b.from}`} id={`${id}-b${i}`} x1={b.x1} y1={b.y1} x2={b.x2} y2={b.y2}>
            <stop offset="0" stopColor={b.from} />
            <stop offset="1" stopColor={b.to} />
          </linearGradient>
        ))}
        {art.ribbons.map((r, i) => (
          <linearGradient key={`${r.d}:${r.from}`} id={`${id}-r${i}`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor={r.from} />
            <stop offset="1" stopColor={r.to} />
          </linearGradient>
        ))}
        <pattern id={`${id}-grain`} width="104" height="104" patternUnits="userSpaceOnUse">
          {art.grain.map((g) => (
            <circle key={`${g.x}:${g.y}:${g.color}`} cx={g.x} cy={g.y} r={g.r} fill={g.color} opacity={g.opacity} />
          ))}
        </pattern>
        <linearGradient id={`${id}-sx`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={W} y2="0">
          <stop offset="0" stopColor={art.scrim} stopOpacity={0.86} />
          <stop offset="0.46" stopColor={art.scrim} stopOpacity={0.78} />
          <stop offset="0.64" stopColor={art.scrim} stopOpacity={0.6} />
          <stop offset="0.82" stopColor={art.scrim} stopOpacity={0.18} />
          <stop offset="1" stopColor={art.scrim} stopOpacity={0} />
        </linearGradient>
        <linearGradient id={`${id}-sy`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={H}>
          <stop offset="0.4" stopColor={art.scrim} stopOpacity={0} />
          <stop offset="1" stopColor={art.scrim} stopOpacity={0.34} />
        </linearGradient>
      </defs>
      <rect width={W} height={H} fill={`url(#${id}-bg)`} />
      {art.washes.map((w, i) => (
        <ellipse
          key={`${w.cx}:${w.cy}:${w.color}`}
          cx={w.cx}
          cy={w.cy}
          rx={w.rx}
          ry={w.ry}
          transform={`rotate(${w.rotation} ${w.cx} ${w.cy})`}
          fill={`url(#${id}-w${i})`}
          opacity={w.opacity}
        />
      ))}
      {art.blobs.map((b, i) => (
        <path
          key={`${b.d}:${b.opacity}`}
          d={b.d}
          fill={`url(#${id}-b${i})`}
          opacity={b.opacity}
          stroke={b.stroke?.color}
          strokeOpacity={b.stroke?.opacity}
          strokeWidth={b.stroke?.width}
        />
      ))}
      {art.shards.map((s) => (
        <polygon
          key={s.points}
          points={s.points}
          fill={s.fill}
          fillOpacity={s.fillOpacity}
          stroke={s.stroke}
          strokeOpacity={s.strokeOpacity}
          strokeWidth={s.strokeWidth}
          strokeDasharray={s.dash}
          strokeLinejoin={s.linejoin}
        />
      ))}
      {art.rings.map((r) => (
        <ellipse
          key={`${r.cx}:${r.cy}:${r.rx}:${r.color}`}
          cx={r.cx}
          cy={r.cy}
          rx={r.rx}
          ry={r.ry}
          fill="none"
          stroke={r.color}
          strokeOpacity={r.opacity}
          strokeWidth={r.width}
          strokeDasharray={r.dash}
          strokeLinecap="round"
          transform={`rotate(${r.rotation} ${r.cx} ${r.cy})`}
        />
      ))}
      {art.ribbons.map((r, i) => (
        <path
          key={`${r.d}:${r.opacity}`}
          d={r.d}
          fill="none"
          stroke={`url(#${id}-r${i})`}
          strokeOpacity={r.opacity}
          strokeWidth={r.width}
          strokeLinecap="round"
          strokeDasharray={r.dash}
        />
      ))}
      <rect width={W} height={H} fill={`url(#${id}-grain)`} />
      <rect width={W} height={H} fill={`url(#${id}-sx)`} />
      <rect width={W} height={H} fill={`url(#${id}-sy)`} />
      {art.sparkles.map((s) => (
        <Sparkle key={`${s.kind}:${s.x}:${s.y}:${s.color}`} sparkle={s} />
      ))}
    </svg>
  );
}
