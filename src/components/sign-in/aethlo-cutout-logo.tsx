import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";

/**
 * AethloCutoutLogo – static two-layer paper cutout
 *
 *   top sheet   : a sheet in the page's surface colour, raised above the back,
 *                 with the Aethlo logo cut out of it as a hole
 *   back layer  : the logo's teal, seen through the hole
 *
 * The top sheet casts a deep, soft shadow into the hole, which gives the depth.
 * The A-shaped graph is followed by the rest of the name ("ethlo" by default),
 * cut out of the same sheet so the whole wordmark reads as one carved surface.
 * The sheet never moves. The only motion is the "spark": a white point that travels
 * the network in trips. Each trip runs several hops along the shortest path to a
 * random node at least 3 edges away (preferring another part of the figure:
 * head, left leg, right leg). A glowing tail follows the head along the same route;
 * when the head arrives it waits until the tail has fully drawn into it, then the
 * next trip starts from that node. It is drawn
 * at the level of the top sheet so the shadow never covers it. Turn it off with spark={false};
 * it is also off under prefers-reduced-motion. `surface` accepts any CSS colour, including var(--your-token), so
 * the sheet can be continuous with the rest of the page.
 */

type Region = "head" | "left" | "right" | "core";
type Node = { x: number; y: number; r: number; region: Region };

// Geometry taken 1:1 from logo.svg (viewBox 0 0 296 392). Node stroke is 8.
const NODES: Node[] = [
  { x: 149, y: 24, r: 20, region: "head" }, // 0 head
  { x: 107, y: 137, r: 20, region: "head" }, // 1 left shoulder
  { x: 189, y: 137, r: 20, region: "head" }, // 2 right shoulder
  { x: 24, y: 368, r: 20, region: "left" }, // 3 left foot
  { x: 272, y: 368, r: 20, region: "right" }, // 4 right foot
  { x: 149, y: 271, r: 5, region: "core" }, // 5 hip
  { x: 149, y: 118, r: 10, region: "head" }, // 6 neck
  { x: 123, y: 233, r: 10, region: "left" }, // 7
  { x: 175, y: 233, r: 10, region: "right" }, // 8
  { x: 189, y: 287, r: 5, region: "right" }, // 9
  { x: 107, y: 287, r: 5, region: "left" }, // 10
  { x: 194, y: 248, r: 5, region: "right" }, // 11
  { x: 104, y: 248, r: 5, region: "left" }, // 12
  { x: 217, y: 265, r: 10, region: "right" }, // 13
  { x: 81, y: 265, r: 10, region: "left" }, // 14
  { x: 78, y: 319, r: 4, region: "left" }, // 15
  { x: 223, y: 319, r: 4, region: "right" }, // 16
  { x: 69, y: 358, r: 10, region: "left" }, // 17
  { x: 229, y: 358, r: 10, region: "right" }, // 18
];

const EDGES: [number, number][] = [
  [1, 0], [2, 0], [6, 0], [6, 1], [2, 6],
  [3, 1], [4, 2], [7, 1], [8, 2], [11, 2], [12, 1],
  [5, 7], [5, 8], [10, 5], [5, 9],
  [14, 12], [10, 12], [9, 11], [13, 11],
  [14, 15], [16, 9], [16, 13], [15, 10],
  [3, 15], [4, 16], [15, 17], [18, 16],
];

const PAD = 40;
// the A spans y 0..392 (feet bottoms at 392); the wordmark sits on that baseline
const BASELINE = 392;
const FONT_SIZE = 300; // x-height ≈ 0.52 × size ≈ 155 – about the A's lower body
const GAP = 34; // space between the A and the "e"
const NEIGHBOURS: number[][] = NODES.map((_, i) =>
  EDGES.flatMap(([a, b]) => (a === i ? [b] : b === i ? [a] : [])),
);
const LEN = (a: number, b: number) => Math.hypot(NODES[a].x - NODES[b].x, NODES[a].y - NODES[b].y);

/** BFS hop counts from `s`, and a shortest (by length) path to `t` via Dijkstra. */
function hops(s: number) {
  const h = NODES.map(() => Infinity);
  h[s] = 0;
  const q = [s];
  while (q.length) {
    const u = q.shift()!;
    for (const v of NEIGHBOURS[u]) if (h[v] === Infinity) { h[v] = h[u] + 1; q.push(v); }
  }
  return h;
}
function shortestPath(s: number, t: number) {
  const d = NODES.map(() => Infinity), prev = NODES.map(() => -1), done = NODES.map(() => false);
  d[s] = 0;
  for (;;) {
    let u = -1;
    for (let i = 0; i < d.length; i++) if (!done[i] && (u < 0 || d[i] < d[u])) u = i;
    if (u < 0 || d[u] === Infinity || u === t) break;
    done[u] = true;
    for (const v of NEIGHBOURS[u]) if (d[u] + LEN(u, v) < d[v]) { d[v] = d[u] + LEN(u, v); prev[v] = u; }
  }
  const path: number[] = [];
  for (let v = t; v !== -1; v = prev[v]) path.unshift(v);
  return path;
}
type Trip = { t0: number; path: number[]; cum: number[]; total: number; ms: number };
function planTrip(from: number, t0: number, speed: number): Trip {
  const h = hops(from);
  const far = NODES.map((_, i) => i).filter((i) => h[i] >= 3 && h[i] < Infinity);
  const otherRegion = far.filter((i) => NODES[i].region !== NODES[from].region && NODES[i].region !== "core");
  const pool = otherRegion.length ? otherRegion : far.length ? far : NODES.map((_, i) => i).filter((i) => i !== from);
  const path = shortestPath(from, pool[Math.floor(Math.random() * pool.length)]);
  const cum = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + LEN(path[i - 1], path[i]));
  const total = cum[cum.length - 1];
  return { t0, path, cum, total, ms: (total / speed) * 1000 };
}

export interface AethloCutoutLogoProps {
  /** Width in px or any CSS length; height follows the aspect ratio. Default 300. */
  size?: number | string;
  /** Colour of the back layer seen through the hole. Default the app's cyan-300 / primary #4bb09a. */
  color?: string;
  /** Colour of the top sheet: use the colour of the surface around it. Default #f3f7f6. */
  surface?: string;
  /** Text after the A. Default "ethlo". Pass "" for the A alone. */
  text?: string;
  /** Font for the text, a CSS font-family. Default: inherit the app's font. */
  fontFamily?: string;
  /** Font weight for the text. Default 700 (the nav bar's font-bold wordmark). */
  fontWeight?: number;
  /** Quiet edge sparks on the A. Default true. */
  spark?: boolean;
  /** Spark travel speed in logo units per second. Default 170. */
  speed?: number;
  /** Extra rest after the tail has caught up, in ms. Default 250. */
  pause?: number;
  /** Length of the glowing tail, in logo units. Default 110. */
  trail?: number;
  /** How high the top sheet sits above the back, 0–2 (shadow depth). Default 1. */
  depth?: number;
  className?: string;
  title?: string;
}

export default function AethloCutoutLogo({
  size = 300,
  color = "#4bb09a",
  surface = "#f3f7f6",
  depth = 1,
  spark = true,
  speed = 170,
  pause = 250,
  trail = 110,
  text = "ethlo",
  fontFamily = "inherit",
  fontWeight = 700,
  className,
  title = "Aethlo",
}: AethloCutoutLogoProps) {
  const uid = "ac" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  // Animation clock and the current trip. The trip is advanced inside the
  // frame callback (not during render), so render stays pure.
  const [frame, setFrame] = useState<{ now: number; trip: Trip } | null>(null);
  useEffect(() => {
    if (!spark) return;
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (mq?.matches) return;
    let raf = 0;
    let trip: Trip | null = null;
    const tick = (t: number) => {
      if (!trip) {
        // the first trip starts from a random node
        trip = planTrip(Math.floor(Math.random() * NODES.length), t, speed);
      } else {
        // a trip is over once the tail has reached the end (plus a short rest)
        const L = Math.min(trail, trip.total);
        if (((t - trip.t0) / 1000) * speed > trip.total + L + (pause / 1000) * speed) {
          trip = planTrip(trip.path[trip.path.length - 1], t, speed);
        }
      }
      setFrame({ now: t, trip });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [spark, speed, trail, pause]);

  const sparks: ReactElement[] = [];
  if (spark && frame) {
    const { now } = frame;
    const T = frame.trip;
    const L = (tr: Trip) => Math.min(trail, tr.total);
    const run = ((now - T.t0) / 1000) * speed;
    const head = Math.min(T.total, run);
    const tail = Math.min(T.total, Math.max(0, run - L(T)));
    const at = (d: number) => {
      let i = 0;
      while (i < T.path.length - 2 && T.cum[i + 1] < d) i++;
      const A = NODES[T.path[i]], B = NODES[T.path[i + 1]];
      const f = Math.min(1, Math.max(0, (d - T.cum[i]) / (T.cum[i + 1] - T.cum[i] || 1)));
      return { x: A.x + (B.x - A.x) * f, y: A.y + (B.y - A.y) * f, A, B, f };
    };
    // tail: short pieces from tail to head, brightening toward the head
    const STEP = 5;
    const span = head - tail;
    if (span > 0.5) {
      const n = Math.max(1, Math.ceil(span / STEP));
      for (let k = 0; k < n; k++) {
        const d0 = tail + (span * k) / n, d1 = tail + (span * (k + 1)) / n;
        const p0 = at(d0), p1 = at(d1);
        const w = (k + 1) / n; // 0 at the tail end, 1 at the head
        sparks.push(
          <g key={`t${k}`} opacity={w * w}>
            <line x1={p0.x} y1={p0.y} x2={p1.x} y2={p1.y} stroke="#fff" strokeOpacity={0.35} strokeWidth={9}
              strokeLinecap="round" filter={`url(#${uid}-soft)`} />
            <line x1={p0.x} y1={p0.y} x2={p1.x} y2={p1.y} stroke="#fff" strokeOpacity={0.75} strokeWidth={2} strokeLinecap="round" />
          </g>,
        );
      }
    }
    // the head: waits on the arrival node until the tail has drawn in
    const h = at(head);
    const dot = (nd: Node) => Math.max(2.2, nd.r * 0.4);
    sparks.push(<circle key="head" cx={h.x} cy={h.y} r={dot(h.A) + (dot(h.B) - dot(h.A)) * h.f} fill="#fff" />);
  }

  // measure the rendered text so the box fits it exactly (re-measured once fonts load)
  const measureRef = useRef<SVGTextElement>(null);
  const [textW, setTextW] = useState(text ? FONT_SIZE * 0.56 * text.length : 0);
  useLayoutEffect(() => {
    const m = () => setTextW(text && measureRef.current ? measureRef.current.getComputedTextLength() : 0);
    m();
    document.fonts?.ready.then(m);
  }, [text, fontFamily, fontWeight]);
  const textX = 296 + GAP;
  const BOX = { x: -PAD, y: -PAD, w: 296 + (text ? GAP + textW : 0) + 2 * PAD, h: 392 + 2 * PAD };
  const all = { x: BOX.x, y: BOX.y, width: BOX.w, height: BOX.h };
  // the sheet overhangs the box so its shifted shadow never exposes teal at the box edges
  const O = 60;
  const sheet = { x: BOX.x - O, y: BOX.y - O, width: BOX.w + 2 * O, height: BOX.h + 2 * O };
  return (
    <svg
      className={className}
      width={size}
      viewBox={`${BOX.x} ${BOX.y} ${BOX.w} ${BOX.h}`}
      role="img"
      aria-label={title}
      style={{ display: "block", height: "auto" }}
    >
      <defs>
        {/* white = sheet, black = cut out */}
        <mask id={`${uid}-hole`} maskUnits="userSpaceOnUse" {...sheet}>
          <rect {...sheet} fill="#fff" />
          <g stroke="#000" strokeWidth={8} strokeLinecap="round">
            {EDGES.map(([a, b], i) => (
              <line key={i} x1={NODES[a].x} y1={NODES[a].y} x2={NODES[b].x} y2={NODES[b].y} />
            ))}
          </g>
          <g fill="#000">
            {NODES.map((n: Node, i) => (
              <circle key={i} cx={n.x} cy={n.y} r={n.r + 4} />
            ))}
          </g>
          {text && (
            <text x={textX} y={BASELINE} fill="#000" fontFamily={fontFamily} fontWeight={fontWeight} fontSize={FONT_SIZE}>
              {text}
            </text>
          )}
        </mask>
        {/* light from the top-left: the raised sheet's shadow falls down-right into the hole */}
        <filter id={`${uid}-lift`} filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB" {...sheet}>
          <feDropShadow dx={5 * depth} dy={8 * depth} stdDeviation={4.5 * depth + 0.5} floodColor="#021b16" floodOpacity={0.55} />
        </filter>
        <filter id={`${uid}-soft`} x="-100%" y="-100%" width="300%" height="300%">
          <feGaussianBlur stdDeviation="3" />
        </filter>
        <radialGradient id={`${uid}-light`} gradientUnits="userSpaceOnUse" cx={90} cy={60} r={420}>
          <stop offset="0" stopColor="#fff" stopOpacity={0.16} />
          <stop offset="0.6" stopColor="#fff" stopOpacity={0} />
          <stop offset="1" stopColor="#000" stopOpacity={0.15} />
        </radialGradient>
      </defs>

      {/* invisible copy used only to measure the text width */}
      <text ref={measureRef} x={0} y={0} fontFamily={fontFamily} fontWeight={fontWeight} fontSize={FONT_SIZE}
        visibility="hidden" aria-hidden="true">{text}</text>

      {/* back layer */}
      <rect {...all} style={{ fill: color }} />
      <rect {...all} fill={`url(#${uid}-light)`} />

      {/* raised top sheet with the logo cut out */}
      <g filter={`url(#${uid}-lift)`}>
        <rect {...sheet} style={{ fill: surface }} mask={`url(#${uid}-hole)`} />
      </g>

      {/* sparks, at the level of the top sheet (above its shadow) */}
      <g pointerEvents="none">{sparks}</g>
    </svg>
  );
}
