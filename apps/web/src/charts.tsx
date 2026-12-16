import { useId, useRef, useState, type PointerEvent } from "react";

/**
 * Small hand-rolled SVG charts. Single series use the accent; categories use the fixed
 * palette below (colour follows the sport, never its rank). Every chart has a tap/hover
 * readout and a table view.
 */

export interface Point {
  date: string;
  value: number;
}

const W = 358;
const PAD = { l: 34, r: 10, t: 14, b: 22 };

/** Validated default categorical palette (light), assigned in this fixed order. */
const PALETTE = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const SPORT_SLOT: Record<string, number> = { swimming: 0, running: 1, strength: 2, skiing: 3, swimrun: 4, cycling: 5, conditioning: 6, other: 7 };
/** Sports beyond the fixed seven fold into "other" rather than getting a generated colour. */
export const sportKey = (sport: string) => (sport in SPORT_SLOT ? sport : "other");
export function sportColor(sport: string): string {
  return PALETTE[SPORT_SLOT[sportKey(sport)]!]!;
}

const shortDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { day: "numeric", month: "short" });
const fmt = (v: number, digits = 0) => v.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits });

/** Round step for about two intervals: 1, 2, 2.5 or 5 times a power of ten. */
function niceStep(span: number): number {
  const raw = span / 2;
  const p = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 2.5, 5, 10].find((m) => m * p >= raw) ?? 10) * p;
}

/** Axis range on round numbers, with the middle tick halfway. */
function niceRange(values: number[], _padFrac = 0.1, zero = false): [number, number] {
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (zero) lo = 0;
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const step = niceStep(hi - lo);
  lo = zero ? 0 : Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  if (!zero && (hi - lo) / step % 2) hi += step; // even number of steps so the mid tick is round
  return [lo, hi];
}

function TableView({ rows, label }: { rows: [string, string][]; label: string }) {
  return (
    <table className="chart-table">
      <caption className="sr-only">{label}</caption>
      <tbody>
        {rows.map(([a, b]) => (
          <tr key={a}>
            <th scope="row">{a}</th>
            <td>{b}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ChartFrame({ title, note, children, table }: { title: string; note?: string; children: React.ReactNode; table: [string, string][] }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <section className="card chart-card">
      <div className="row">
        <h2>{title}</h2>
        <button className="link" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
          {asTable ? "Chart" : "Table"}
        </button>
      </div>
      {note && <p className="chart-note">{note}</p>}
      {asTable ? <TableView rows={table} label={title} /> : children}
    </section>
  );
}

/** Pick the nearest index for a pointer x in viewBox units. */
function useScrub(n: number, xAt: (i: number) => number) {
  const [i, setI] = useState<number | null>(null);
  const ref = useRef<SVGSVGElement>(null);
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const svg = ref.current;
    if (!svg || !n) return;
    const box = svg.getBoundingClientRect();
    const x = ((e.clientX - box.left) / box.width) * W;
    let best = 0;
    for (let k = 1; k < n; k++) if (Math.abs(xAt(k) - x) < Math.abs(xAt(best) - x)) best = k;
    setI(best);
  };
  return { i, ref, handlers: { onPointerMove: move, onPointerDown: move, onPointerLeave: () => setI(null) } };
}

export function LineChart({
  title,
  points,
  unit,
  digits = 0,
  avg,
  avgLabel = "7-day avg",
  band,
  bandLabel = "normal range",
  note,
  height = 150,
  target,
  targetLabel = "target",
  format,
}: {
  title: string;
  points: Point[];
  unit: string;
  digits?: number;
  /** A goal line, e.g. the target time. */
  target?: number | null;
  targetLabel?: string;
  /** Show values another way, e.g. seconds as m:ss (the unit is then left out). */
  format?: (v: number) => string;
  avg?: number | null;
  avgLabel?: string;
  /** A shaded range, e.g. Garmin's normal HRV range. */
  band?: { low: number; high: number } | null;
  bandLabel?: string;
  note?: string;
  height?: number;
}) {
  const H = height;
  const n = points.length;
  const vals = points.map((p) => p.value).concat(avg != null ? [avg] : [], band ? [band.low, band.high] : [], target != null ? [target] : []);
  const show = (v: number, d = digits) => (format ? format(v) : `${fmt(v, d)} ${unit}`);
  const [lo, hi] = n ? niceRange(vals) : [0, 1];
  const x = (k: number) => (n <= 1 ? (PAD.l + W - PAD.r) / 2 : PAD.l + (k * (W - PAD.l - PAD.r)) / (n - 1));
  const y = (v: number) => PAD.t + (1 - (v - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
  const { i, ref, handlers } = useScrub(n, x);
  const ticks = [lo, (lo + hi) / 2, hi];
  const sel = i != null ? points[i] : null;
  const last = points.at(-1);

  return (
    <ChartFrame
      title={title}
      note={[note, band && n > 1 ? `Shaded: ${bandLabel} ${fmt(band.low)}–${fmt(band.high)} ${unit}` : null, avg != null && n > 1 ? `Dashed: ${avgLabel} ${show(avg)}` : null, target != null && n > 1 ? `Dashed: ${targetLabel} ${show(target)}` : null].filter(Boolean).join(" · ") || undefined}
      table={[...points].reverse().map((p) => [shortDate(p.date), show(p.value)])}
    >
      {!n ? (
        <p className="chart-empty">No data yet.</p>
      ) : n === 1 ? (
        <p className="chart-empty">
          One value so far: <strong>{show(points[0]!.value)}</strong> on {shortDate(points[0]!.date)}. The trend shows from the second.
        </p>
      ) : (
        <svg ref={ref} viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={`${title}: latest ${show(last!.value)}`} {...handlers}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="grid" />
              <text x={PAD.l - 6} y={y(t) + 3} className="axis" textAnchor="end">
                {format ? format(t) : fmt(t, Number.isInteger(t) ? 0 : 1)}
              </text>
            </g>
          ))}
          {target != null && <line x1={PAD.l} x2={W - PAD.r} y1={y(target)} y2={y(target)} className="ref-line target" />}
          {band && <rect x={PAD.l} y={y(band.high)} width={W - PAD.l - PAD.r} height={y(band.low) - y(band.high)} className="band" />}
          {avg != null && <line x1={PAD.l} x2={W - PAD.r} y1={y(avg)} y2={y(avg)} className="ref-line" />}
          <polyline points={points.map((p, k) => `${x(k)},${y(p.value)}`).join(" ")} className="series-line" />
          <circle cx={x(n - 1)} cy={y(last!.value)} r={4.5} className="series-dot" />
          <text x={PAD.l} y={H - 6} className="axis">
            {shortDate(points[0]!.date)}
          </text>
          <text x={W - PAD.r} y={H - 6} className="axis" textAnchor="end">
            {shortDate(last!.date)}
          </text>
          {sel && (
            <g pointerEvents="none">
              <line x1={x(i!)} x2={x(i!)} y1={PAD.t} y2={H - PAD.b} className="crosshair" />
              <circle cx={x(i!)} cy={y(sel.value)} r={5} className="series-dot ring" />
              <Tooltip x={x(i!)} lines={[shortDate(sel.date), show(sel.value)]} />
            </g>
          )}
        </svg>
      )}
    </ChartFrame>
  );
}

function Tooltip({ x, lines }: { x: number; lines: string[] }) {
  const w = 92;
  const left = Math.min(Math.max(x - w / 2, 2), W - w - 2);
  return (
    <g>
      <rect x={left} y={0} width={w} height={14 * lines.length + 6} rx={6} className="tip-box" />
      {lines.map((l, k) => (
        <text key={k} x={left + w / 2} y={14 + k * 14} textAnchor="middle" className={k ? "tip-strong" : "tip"}>
          {l}
        </text>
      ))}
    </g>
  );
}

/** Daily bars against a target line, e.g. calories per day. */
export function BarChart({ title, points, unit, target, targetLabel = "target", note, height = 150, weekly = false, digits = 0 }: { title: string; points: (Point & { missing?: boolean })[]; unit: string; target?: number | null; targetLabel?: string; note?: string; height?: number; weekly?: boolean; digits?: number }) {
  const label = (d: string) => (weekly ? `wk ${shortDate(d)}` : shortDate(d));
  const H = height;
  const n = points.length;
  const [, hi] = niceRange(points.map((p) => p.value).concat(target ? [target] : []), 0.08, true);
  const slot = (W - PAD.l - PAD.r) / Math.max(n, 1);
  const bw = Math.max(4, slot - 4);
  const x = (k: number) => PAD.l + k * slot + (slot - bw) / 2;
  const y = (v: number) => PAD.t + (1 - v / hi) * (H - PAD.t - PAD.b);
  const { i, ref, handlers } = useScrub(n, (k) => x(k) + bw / 2);
  const sel = i != null ? points[i] : null;
  const clip = useId();
  return (
    <ChartFrame
      title={title}
      note={[note, target ? `Dashed: ${targetLabel} ${fmt(target)} ${unit}` : null].filter(Boolean).join(" · ") || undefined}
      table={[...points].reverse().map((p) => [label(p.date), p.missing ? "not logged" : `${fmt(p.value, digits)} ${unit}`])}
    >
      {points.every((p) => p.missing || !p.value) ? (
        <p className="chart-empty">Nothing logged yet.</p>
      ) : (
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={title} {...handlers}>
        {[0, hi / 2, hi].map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={PAD.l - 6} y={y(t) + 3} className="axis" textAnchor="end">
              {t >= 1000 ? `${fmt(t / 1000, t % 1000 ? 1 : 0)}k` : fmt(t)}
            </text>
          </g>
        ))}
        <clipPath id={clip}>
          <rect x={0} y={0} width={W} height={y(0)} />
        </clipPath>
        <g clipPath={`url(#${clip})`}>
          {points.map((p, k) =>
            p.missing ? null : (
              <rect key={p.date} x={x(k)} y={y(p.value)} width={bw} height={y(0) - y(p.value) + 4} rx={4} className={k === i ? "col active" : "col"} />
            ),
          )}
        </g>
        {target ? <line x1={PAD.l} x2={W - PAD.r} y1={y(target)} y2={y(target)} className="ref-line" /> : null}
        <text x={PAD.l} y={H - 6} className="axis">
          {n ? shortDate(points[0]!.date) : ""}
        </text>
        <text x={W - PAD.r} y={H - 6} className="axis" textAnchor="end">
          {n ? shortDate(points.at(-1)!.date) : ""}
        </text>
        {sel && <Tooltip x={x(i!) + bw / 2} lines={[label(sel.date), sel.missing ? "not logged" : `${fmt(sel.value, digits)} ${unit}`]} />}
      </svg>
      )}
    </ChartFrame>
  );
}

/** Weekly minutes stacked by sport, with a legend (identity never by colour alone). */
export function StackedWeeks({ weeks: raw, sports: rawSports }: { weeks: { start: string; bySport: Record<string, number>; total: number }[]; sports: string[] }) {
  const H = 170;
  const weeks = raw.map((w) => {
    const bySport: Record<string, number> = {};
    for (const [s, v] of Object.entries(w.bySport)) bySport[sportKey(s)] = (bySport[sportKey(s)] ?? 0) + v;
    return { ...w, bySport };
  });
  const sports = [...new Set(rawSports.map(sportKey))];
  const n = weeks.length;
  const order = [...sports].sort((a, b) => (SPORT_SLOT[a] ?? 99) - (SPORT_SLOT[b] ?? 99) || a.localeCompare(b));
  const [, hi] = niceRange(weeks.map((w) => w.total).concat([60]), 0.1, true);
  const slot = (W - PAD.l - PAD.r) / n;
  const bw = Math.min(26, slot - 8);
  const x = (k: number) => PAD.l + k * slot + (slot - bw) / 2;
  const y = (v: number) => PAD.t + (1 - v / hi) * (H - PAD.t - PAD.b);
  const { i, ref, handlers } = useScrub(n, (k) => x(k) + bw / 2);
  const sel = i != null ? weeks[i] : null;
  const table: [string, string][] = [...weeks].reverse().map((w) => [`Week of ${shortDate(w.start)}`, w.total ? `${w.total} min (${order.filter((s) => w.bySport[s]).map((s) => `${s} ${w.bySport[s]}`).join(", ")})` : "–"]);

  return (
    <ChartFrame title="Minutes per week" note="By sport, last 8 weeks" table={table}>
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Training minutes per week by sport" {...handlers}>
        {[0, hi / 2, hi].map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={PAD.l - 6} y={y(t) + 3} className="axis" textAnchor="end">
              {fmt(t)}
            </text>
          </g>
        ))}
        {weeks.map((w, k) => {
          let acc = 0;
          const segs = order.filter((s) => w.bySport[s]);
          return (
            <g key={w.start} opacity={i == null || i === k ? 1 : 0.45}>
              {segs.map((s, j) => {
                const v = w.bySport[s]!;
                const top = y(acc + v);
                const bottom = y(acc);
                acc += v;
                const h = Math.max(1, bottom - top - (j < segs.length - 1 ? 2 : 0)); // 2px gap between segments
                const isTop = j === segs.length - 1;
                return isTop ? (
                  <g key={s}>
                    <rect x={x(k)} y={top} width={bw} height={h} rx={4} fill={sportColor(s)} />
                    {h > 4 && <rect x={x(k)} y={top + h / 2} width={bw} height={h / 2} fill={sportColor(s)} />}
                  </g>
                ) : (
                  <rect key={s} x={x(k)} y={top} width={bw} height={h} fill={sportColor(s)} />
                );
              })}
              {w.total > 0 && (
                <text x={x(k) + bw / 2} y={y(w.total) - 4} className="axis" textAnchor="middle">
                  {w.total}
                </text>
              )}
              <text x={x(k) + bw / 2} y={H - 6} className="axis" textAnchor="middle">
                {k === n - 1 ? "now" : new Date(`${w.start}T12:00:00`).toLocaleDateString([], { day: "numeric", month: "numeric" })}
              </text>
            </g>
          );
        })}
        {sel && sel.total > 0 && <Tooltip x={x(i!) + bw / 2} lines={[`wk ${shortDate(sel.start)}`, `${sel.total} min`]} />}
      </svg>
      <ul className="legend">
        {order.map((s) => (
          <li key={s}>
            <span className="swatch" style={{ background: sportColor(s) }} aria-hidden="true" />
            {s}
          </li>
        ))}
      </ul>
    </ChartFrame>
  );
}

/** Horizontal progress bar with label and numbers. */
export function Progress({ label, value, target, unit }: { label: string; value: number; target: number | null; unit: string }) {
  const pct = target ? Math.min(100, (value / target) * 100) : 0;
  const over = target != null && value > target;
  return (
    <div className="progress">
      <div className="row">
        <span>{label}</span>
        <span className="muted">
          {fmt(value)}
          {target ? ` / ${fmt(target)}` : ""} {unit}
          {over ? " · over" : ""}
        </span>
      </div>
      <div className="bar-track" role="progressbar" aria-label={label} aria-valuenow={value} aria-valuemin={0} aria-valuemax={target ?? undefined}>
        <div style={{ width: `${target ? pct : 0}%` }} />
      </div>
    </div>
  );
}
