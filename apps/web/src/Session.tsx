import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { api, errorText } from "./api.ts";

interface Split { n: number; km: number; seconds: number; avgHr: number | null; ascent: number }
interface SessionData {
  id: string;
  date: string;
  sport: string;
  title: string | null;
  minutes: number | null;
  movingS: number | null;
  km: number | null;
  avgHr: number | null;
  maxHr: number | null;
  rpe: number | null;
  load: number | null;
  calories: number | null;
  notes: string | null;
  fromGarmin: boolean;
  sets: { exercise: string; reps: number | null; weightKg: number | null; warmup: boolean }[];
  route: {
    line: [number, number][];
    hiddenM: number;
    tooShortToShow: boolean;
    ascent: number;
    descent: number;
    splits: Split[];
    profile: [number, number | null, number | null][];
  } | null;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ");
const longDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
/** Sports where speed reads better than pace. */
const bySpeed = (sport: string) => /cycl|bike|ski/.test(sport);
const paceOrSpeed = (sport: string, km: number, s: number) => (bySpeed(sport) ? `${((km / s) * 3600).toFixed(1)} km/h` : `${mmss(s / km)} /km`);

function RouteMap({ line }: { line: [number, number][] }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!el.current || line.length < 2) return;
    const map = L.map(el.current, { zoomControl: false, attributionControl: true, scrollWheelZoom: false });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    const route = L.polyline(line, { color: "#0e7a6b", weight: 4, opacity: 0.95 }).addTo(map);
    const dot = (p: [number, number], fill: string) => L.circleMarker(p, { radius: 6, color: "#fff", weight: 2, fillColor: fill, fillOpacity: 1 }).addTo(map);
    dot(line[0]!, "#0e7a6b").bindTooltip("Start");
    dot(line.at(-1)!, "#15191e").bindTooltip("Finish");
    map.fitBounds(route.getBounds(), { padding: [18, 18] });
    return () => void map.remove();
  }, [line]);
  return <div ref={el} className="route-map" role="img" aria-label="Map of the route" />;
}

/** A small line chart along the distance, with a tap-and-drag readout. */
function AlongRoute({ title, points, unit }: { title: string; points: [number, number][]; unit: string }) {
  const [i, setI] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  if (points.length < 2) return null;
  const W = 340, H = 110, P = { l: 34, r: 8, t: 8, b: 20 };
  const maxD = points.at(-1)![0];
  const vs = points.map((p) => p[1]);
  let lo = Math.min(...vs), hi = Math.max(...vs);
  if (hi - lo < 4) (lo -= 2), (hi += 2);
  const x = (d: number) => P.l + (d / maxD) * (W - P.l - P.r);
  const y = (v: number) => P.t + (1 - (v - lo) / (hi - lo)) * (H - P.t - P.b);
  const move = (e: React.PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    const d = ((e.clientX - r.left) / r.width * W - P.l) / (W - P.l - P.r) * maxD;
    let best = 0;
    for (let k = 1; k < points.length; k++) if (Math.abs(points[k]![0] - d) < Math.abs(points[best]![0] - d)) best = k;
    setI(best);
  };
  const sel = i != null ? points[i]! : null;
  return (
    <section className="card chart-card">
      <div className="row">
        <h2>{title}</h2>
        <span className="muted small">{sel ? `${(sel[0] / 1000).toFixed(2)} km · ${Math.round(sel[1])} ${unit}` : `${Math.round(lo)}–${Math.round(hi)} ${unit}`}</span>
      </div>
      <svg ref={svg} viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={`${title} along the route, ${Math.round(lo)} to ${Math.round(hi)} ${unit}`} onPointerMove={move} onPointerDown={move} onPointerLeave={() => setI(null)}>
        {[lo, hi].map((t) => (
          <g key={t}>
            <line x1={P.l} x2={W - P.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={P.l - 6} y={y(t) + 3} className="axis" textAnchor="end">{Math.round(t)}</text>
          </g>
        ))}
        <polyline points={points.map((p) => `${x(p[0])},${y(p[1])}`).join(" ")} className="series-line" />
        <text x={P.l} y={H - 4} className="axis">0 km</text>
        <text x={W - P.r} y={H - 4} className="axis" textAnchor="end">{(maxD / 1000).toFixed(1)} km</text>
        {sel && (
          <g pointerEvents="none">
            <line x1={x(sel[0])} x2={x(sel[0])} y1={P.t} y2={H - P.b} className="crosshair" />
            <circle cx={x(sel[0])} cy={y(sel[1])} r={4.5} className="series-dot" />
          </g>
        )}
      </svg>
    </section>
  );
}

function Splits({ splits, sport }: { splits: Split[]; sport: string }) {
  if (splits.length < 2) return null;
  const speed = bySpeed(sport);
  // Bar length = speed relative to the fastest split, so a longer bar always means faster.
  const v = splits.map((s) => s.km / s.seconds);
  const fastest = Math.max(...v);
  return (
    <section className="card">
      <h2>Splits</h2>
      <table className="splits">
        <thead>
          <tr><th>Km</th><th>{speed ? "Speed" : "Pace"}</th><th aria-label="Relative speed" /><th>HR</th><th>Climb</th></tr>
        </thead>
        <tbody>
          {splits.map((s, k) => (
            <tr key={s.n}>
              <td>{s.km < 0.999 ? s.km.toFixed(2) : s.n}</td>
              <td className="num">{paceOrSpeed(sport, s.km, s.seconds)}</td>
              <td className="bar-cell"><span style={{ width: `${(v[k]! / fastest) * 100}%` }} /></td>
              <td className="num">{s.avgHr ?? "–"}</td>
              <td className="num">{s.ascent ? `${s.ascent} m` : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">Moving time only: stops are left out.</p>
    </section>
  );
}

export function Session({ id, onBack }: { id: string; onBack: () => void }) {
  const [d, setD] = useState<SessionData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<SessionData>(`/api/sessions/${id}`).then(setD, (e) => setError(errorText(e)));
  }, [id]);
  if (error) return <p className="error">{error}</p>;
  if (!d) return <p className="muted">Loading…</p>;
  const r = d.route;
  const moving = d.movingS ?? (d.minutes ? d.minutes * 60 : null);
  const stats = [
    d.km != null && ["Distance", `${d.km} km`],
    d.minutes != null && ["Time", `${d.minutes} min`],
    d.km && moving && ["Avg " + (bySpeed(d.sport) ? "speed" : "pace"), paceOrSpeed(d.sport, d.km, moving)],
    d.avgHr != null && ["Avg HR", `${d.avgHr} bpm`],
    r && r.ascent > 0 && ["Climb", `${r.ascent} m`],
    d.load != null && ["Load", String(Math.round(d.load))],
    d.rpe != null && ["RPE", String(d.rpe)],
    d.calories != null && ["Calories", `${d.calories} kcal`],
  ].filter(Boolean) as [string, string][];
  const work = d.sets.filter((s) => !s.warmup);
  return (
    <>
      <button className="link back-link" onClick={onBack}>‹ Training</button>
      <section className="card">
        <div>
          <h2>{d.title ?? cap(d.sport)}</h2>
          <p className="muted small">{longDate(d.date)} · {cap(d.sport)}{d.fromGarmin ? " · from Garmin" : ""}</p>
        </div>
        {r && !r.tooShortToShow && <RouteMap line={r.line} />}
        {r?.tooShortToShow && <p className="small">The route is too short to show with {r.hiddenM} m hidden at each end.</p>}
        {r && !r.tooShortToShow && r.hiddenM > 0 && <p className="muted small">The first and last {r.hiddenM} m are hidden. Change it in Settings.</p>}
        <div className="session-stats">
          {stats.map(([k, v]) => (
            <div key={k}><span className="muted small">{k}</span><strong>{v}</strong></div>
          ))}
        </div>
        {d.notes && <p>{d.notes}</p>}
      </section>
      {r && <Splits splits={r.splits} sport={d.sport} />}
      {r && <AlongRoute title="Elevation" unit="m" points={r.profile.filter((p) => p[1] != null).map((p) => [p[0], p[1]!])} />}
      {r && <AlongRoute title="Heart rate" unit="bpm" points={r.profile.filter((p) => p[2] != null).map((p) => [p[0], p[2]!])} />}
      {work.length > 0 && (
        <section className="card">
          <h2>Sets</h2>
          <ul className="list">
            {work.map((s, k) => (
              <li key={k} className="list-row static">
                <span className="list-main"><strong>{cap(s.exercise)}</strong></span>
                <span className="list-value">{[s.reps && `${s.reps} reps`, s.weightKg && `${s.weightKg} kg`].filter(Boolean).join(" × ")}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
