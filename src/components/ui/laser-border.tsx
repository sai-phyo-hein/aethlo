import { ReactNode, useEffect, useRef } from "react";

interface LaserBorderProps {
  active: boolean;
  children: ReactNode;
  className?: string;
  duration?: number;
}

const STEPS = 800;
const RADIUS = 16;

function getPoints(w: number, h: number) {
  const r = RADIUS;
  const points: { x: number; y: number }[] = [];
  const sw = w - 2 * r;
  const sh = h - 2 * r;
  const arcLen = (Math.PI / 2) * r;
  const total = 2 * sw + 2 * sh + 4 * arcLen;

  for (let i = 0; i < STEPS; i++) {
    let d = (i / STEPS) * total;
    if (d <= sw) { points.push({ x: r + d, y: 0 }); continue; }
    d -= sw;
    if (d <= arcLen) { const a = -Math.PI/2 + (d/arcLen)*(Math.PI/2); points.push({ x: w-r+Math.cos(a)*r, y: r+Math.sin(a)*r }); continue; }
    d -= arcLen;
    if (d <= sh) { points.push({ x: w, y: r + d }); continue; }
    d -= sh;
    if (d <= arcLen) { const a = (d/arcLen)*(Math.PI/2); points.push({ x: w-r+Math.cos(a)*r, y: h-r+Math.sin(a)*r }); continue; }
    d -= arcLen;
    if (d <= sw) { points.push({ x: w-r-d, y: h }); continue; }
    d -= sw;
    if (d <= arcLen) { const a = Math.PI/2+(d/arcLen)*(Math.PI/2); points.push({ x: r+Math.cos(a)*r, y: h-r+Math.sin(a)*r }); continue; }
    d -= arcLen;
    if (d <= sh) { points.push({ x: 0, y: h-r-d }); continue; }
    d -= sh;
    const a = Math.PI+(d/arcLen)*(Math.PI/2);
    points.push({ x: r+Math.cos(a)*r, y: r+Math.sin(a)*r });
  }
  return points;
}

export const LaserBorder = ({
  active,
  children,
  className = "",
  duration = 2000,
}: LaserBorderProps) => {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rafRef = useRef<number>(0);
  const startRef = useRef<number | null>(null);
  const activeRef = useRef(active);
  const durationRef = useRef(duration);
  activeRef.current = active;
  durationRef.current = duration;

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrapper = wrapperRef.current;
    if (!canvas || !wrapper) return;
    const ctx = canvas.getContext("2d")!;

    function syncSize() {
      // getBoundingClientRect is accurate after paint; fallback to offset dims
      const rect = wrapper!.getBoundingClientRect();
      const w = rect.width || wrapper!.offsetWidth;
      const h = rect.height || wrapper!.offsetHeight;
      if (canvas!.width !== w || canvas!.height !== h) {
        canvas!.width = w;
        canvas!.height = h;
      }
    }

    function draw(ts: number) {
      syncSize();
      const w = canvas!.width;
      const h = canvas!.height;
      ctx.clearRect(0, 0, w, h);

      if (!activeRef.current || w === 0 || h === 0) {
        rafRef.current = requestAnimationFrame(draw);
        return;
      }

      if (startRef.current === null) startRef.current = ts;
      const progress = ((ts - startRef.current) % durationRef.current) / durationRef.current;
      const pts = getPoints(w, h);
      const idx = Math.floor(progress * STEPS);
      const dot = pts[idx];

      // fading tail
      const tailLen = Math.floor(STEPS * 0.07);
      for (let i = tailLen; i >= 0; i--) {
        const t = 1 - i / tailLen;
        const tp = pts[(idx - i + STEPS) % STEPS];
        ctx.beginPath();
        ctx.arc(tp.x, tp.y, 1 + t * 2.5, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(34,211,238,${(t * 0.5).toFixed(2)})`;
        ctx.fill();
      }

      // tiny tip glow
      const g2 = ctx.createRadialGradient(dot.x, dot.y, 0, dot.x, dot.y, 4);
      g2.addColorStop(0, "rgba(255,255,255,1)");
      g2.addColorStop(0.5, "rgba(34,211,238,0.8)");
      g2.addColorStop(1, "rgba(34,211,238,0)");
      ctx.beginPath();
      ctx.arc(dot.x, dot.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = g2;
      ctx.fill();

      // bright white core
      ctx.beginPath();
      ctx.arc(dot.x, dot.y, 1.5, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();

      rafRef.current = requestAnimationFrame(draw);
    }

    startRef.current = null;

    const ro = new ResizeObserver(syncSize);
    ro.observe(wrapper);

    // Delay first frame until after paint so getBoundingClientRect is valid
    const id = requestAnimationFrame(() => {
      syncSize();
      rafRef.current = requestAnimationFrame(draw);
    });

    return () => {
      cancelAnimationFrame(id);
      cancelAnimationFrame(rafRef.current);
      ro.disconnect();
    };
  }, []);

  // Reset trail when active turns on
  useEffect(() => {
    if (active) startRef.current = null;
  }, [active]);

  return (
    <div ref={wrapperRef} className={`relative ${className}`} style={{ isolation: "isolate" }}>
      {/* Children rendered first so wrapper gets natural height */}
      <div style={{ position: "relative", zIndex: 1 }}>
        {children}
      </div>

      {/* Canvas overlaid on top, pointer-events off */}
      <canvas
        ref={canvasRef}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          zIndex: 2,
          pointerEvents: "none",
          borderRadius: `${RADIUS}px`,
        }}
      />
    </div>
  );
};