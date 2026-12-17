import { useEffect, useState } from "react";
import { api, errorText } from "./api.ts";
import { BarChart } from "./charts.tsx";

interface Friend { id: string; name: string; shares: { goals: boolean; events: boolean; training: boolean; joint: boolean } }
interface Prog { status: string; fraction: number | null; unit: string; target: number | null; latest: number | null; start: number | null }
interface Profile {
  id: string;
  name: string;
  shares: Friend["shares"];
  goals?: { title: string; deadline: string | null; horizon: string; progress: Prog | null; subSummary: { total: number; onTrack: number; achieved: number; fraction: number | null } | null; subs: { title: string; progress: Prog | null }[] }[];
  events?: { name: string; date: string; sport: string | null; priority: string; format: string | null; result: string | null; status: string }[];
  training?: { weeks: { start: string; minutes: number; sessions: number }[]; recent: { date: string; sport: string; title: string | null; minutes: number | null; km: number | null }[] };
}

const STATUS: Record<string, string> = { achieved: "Achieved", ahead: "Ahead of pace", on_track: "On track", behind: "Behind pace" };
const day = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { day: "numeric", month: "short" });
const val = (v: number, unit: string) => (unit === "s" ? `${Math.floor(v / 60)}:${String(Math.round(v % 60)).padStart(2, "0")}` : `${Math.round(v * 10) / 10} ${unit}`);
const today = () => new Date().toLocaleDateString("en-CA");

function Bar({ fraction }: { fraction: number | null }) {
  if (fraction == null) return null;
  return <span className="sub-track" aria-hidden="true"><span style={{ width: `${Math.min(1, Math.max(0, fraction)) * 100}%` }} /></span>;
}

function ProfileView({ id, onBack, onAsk }: { id: string; onBack: () => void; onAsk: (draft: string) => void }) {
  const [p, setP] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Profile>(`/api/friends/${id}/profile`).then(setP, (e) => setError(errorText(e)));
  }, [id]);
  if (error) return <p className="error">{error}</p>;
  if (!p) return <p className="muted">Loading…</p>;
  const nothing = !p.shares.goals && !p.shares.events && !p.shares.training;
  const upcoming = (p.events ?? []).filter((e) => e.date >= today());
  const past = (p.events ?? []).filter((e) => e.date < today());
  return (
    <>
      <button className="link back-link" onClick={onBack}>‹ Friends</button>
      <section className="card">
        <h2>{p.name}</h2>
        {nothing && <p>{p.name} isn't sharing anything yet.</p>}
        {p.shares.joint ? (
          <button onClick={() => onAsk(`Let's plan a joint workout with ${p.name}: `)}>Train together</button>
        ) : (
          <p className="muted small">{p.name} hasn't switched on joint workouts.</p>
        )}
      </section>

      {p.goals && (
        <section className="card">
          <h2>Goals</h2>
          {p.goals.length === 0 && <p>No active goals.</p>}
          <ul className="sub-list">
            {p.goals.map((g, k) => {
              const fr = g.progress?.fraction ?? g.subSummary?.fraction ?? null;
              const status = g.progress?.status;
              return (
                <li key={k} className="sub-goal">
                  <div className="sub-row static">
                    <span className="sub-main">
                      <strong>{g.title}</strong>
                      <span className="muted small">
                        {g.progress?.target != null ? `${g.progress.latest != null ? val(g.progress.latest, g.progress.unit) : "–"} → ${val(g.progress.target, g.progress.unit)}` : g.subSummary ? `${g.subSummary.onTrack} of ${g.subSummary.total} sub-goals on track` : ""}
                        {g.deadline ? ` · by ${day(g.deadline)}` : ""}
                      </span>
                      <Bar fraction={fr} />
                      {g.subs.map((x, n) => (
                        <span key={n} className="muted small friend-sub">· {x.title}{x.progress?.status && STATUS[x.progress.status] ? ` (${STATUS[x.progress.status]!.toLowerCase()})` : ""}</span>
                      ))}
                    </span>
                    {status && STATUS[status] && <span className={`status ${status}`}>{STATUS[status]}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {p.events && (
        <section className="card">
          <h2>Events</h2>
          {p.events.length === 0 && <p>No events.</p>}
          <ul className="list">
            {[...upcoming, ...past.reverse()].map((e, k) => (
              <li key={k} className={`event${e.date < today() ? " past" : ""}`}>
                <span className={`prio p${e.priority}`} aria-label={`Priority ${e.priority}`}>{e.priority}</span>
                <span className="list-main">
                  <strong>{e.name}</strong>
                  <span className="muted">{[e.format, e.result && `result ${e.result}`].filter(Boolean).join(" · ")}</span>
                </span>
                <span className="list-value small">{day(e.date)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {p.training && (
        <>
          <BarChart title="Training per week" points={p.training.weeks.map((w) => ({ date: w.start, value: w.minutes }))} unit="min" weekly note="Last 8 weeks; the last bar is this week so far" />
          <section className="card">
            <h2>Recent sessions</h2>
            {p.training.recent.length === 0 && <p>Nothing logged lately.</p>}
            <ul className="list">
              {p.training.recent.map((r, k) => (
                <li key={k} className="list-row static">
                  <span className="list-main">
                    <strong>{r.title ?? r.sport}</strong>
                    <span className="muted">{[day(r.date), r.minutes && `${r.minutes} min`, r.km && `${r.km} km`].filter(Boolean).join(" · ")}</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </>
  );
}

/** Friends, read-only: see what they share, and ask your coach to plan a session together. */
export function Friends({ onAsk }: { onAsk: (draft: string) => void }) {
  const [list, setList] = useState<Friend[] | null>(null);
  const [requests, setRequests] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ friends: Friend[]; incoming: unknown[] }>("/api/friends").then((r) => {
      setList(r.friends);
      setRequests(r.incoming.length);
    }, (e) => setError(errorText(e)));
  }, []);
  useEffect(() => {
    document.querySelector(".dash-body")?.scrollTo({ top: 0 });
  }, [open]);
  if (open) return <ProfileView id={open} onBack={() => setOpen(null)} onAsk={onAsk} />;
  if (error) return <p className="error">{error}</p>;
  if (!list) return <p className="muted">Loading…</p>;
  return (
    <>
      {requests > 0 && <p className="card small">{requests === 1 ? "Someone wants" : `${requests} people want`} to be friends: answer in Settings → People.</p>}
      <section className="card">
        <h2>Friends</h2>
        {list.length === 0 ? (
          <p>No friends yet. Add people on this server in Settings → People; once they accept, you can see what they share and train together.</p>
        ) : (
          <ul className="list">
            {list.map((f) => {
              const shares = [f.shares.goals && "goals", f.shares.events && "events", f.shares.training && "training"].filter(Boolean);
              return (
                <li key={f.id}>
                  <button className="list-row" onClick={() => setOpen(f.id)}>
                    <span className="list-main">
                      <strong>{f.name}</strong>
                      <span className="muted">{shares.length ? `Shares ${shares.join(", ")}` : "Shares nothing yet"}{f.shares.joint ? " · trains together" : ""}</span>
                    </span>
                    <span className="chev" aria-hidden="true">›</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}
