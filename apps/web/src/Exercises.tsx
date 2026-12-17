import { useEffect, useState, type FormEvent } from "react";
import { api, errorText } from "./api.ts";
import { LineChart } from "./charts.tsx";

interface ListItem { id: string; name: string; category: string; equipment: string | null; target: string | null; next: string | null; lastDone: string | null; sessions: number }
interface Target { sets: number | null; repsMin: number | null; repsMax: number | null; weightKg: number | null; durationS: number | null; load: string | null; restS: number | null; stepKg: number | null; text: string; next: string | null; reason: string | null; setBy: string; at: string }
interface Detail {
  id: string;
  name: string;
  aliases: string[];
  category: string;
  equipment: string | null;
  focus: string | null;
  cues: string | null;
  notes: string | null;
  target: Target | null;
  targetHistory: { at: string; text: string; reason: string | null; setBy: string }[];
  best: { kg: number | null; reps: number | null; date: string } | null;
  e1rm: { date: string; value: number }[];
  sessions: { date: string; title: string | null; sets: { reps: number | null; kg: number | null }[]; volume: number }[];
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ");
const day = (d: string) => new Date(d.length === 10 ? `${d}T12:00:00` : d).toLocaleDateString([], { day: "numeric", month: "short" });
const WHO: Record<string, string> = { coach: "Coach", auto: "Automatic raise", user: "You", seed: "From your plan and logs" };

/** The library inside the Strength dashboard: search, filter, tap to open. */
export function ExerciseList({ onOpen }: { onOpen: (id: string) => void }) {
  const [list, setList] = useState<ListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string | null>(null);
  useEffect(() => {
    api<ListItem[]>("/api/exercises").then(setList, (e) => setError(errorText(e)));
  }, []);
  if (error) return <p className="error">{error}</p>;
  if (!list) return null;
  const cats = [...new Set(list.map((e) => e.category))].sort();
  const shown = list.filter((e) => (!cat || e.category === cat) && (!q || e.name.toLowerCase().includes(q.toLowerCase())));
  return (
    <section className="card">
      <div className="row">
        <h2>Exercises</h2>
        <span className="muted small">{list.length}</span>
      </div>
      {list.length === 0 ? (
        <p>No exercises yet. When the coach recommends one, it lands here with its target, and so does anything you log.</p>
      ) : (
        <>
          {list.length > 8 && <input className="search" type="search" placeholder="Search exercises" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search exercises" />}
          {cats.length > 1 && (
            <div className="chips" role="group" aria-label="Category">
              <button className={`chip${cat === null ? " on" : ""}`} aria-pressed={cat === null} onClick={() => setCat(null)}>All</button>
              {cats.map((c) => (
                <button key={c} className={`chip${cat === c ? " on" : ""}`} aria-pressed={cat === c} onClick={() => setCat(c)}>{cap(c)}</button>
              ))}
            </div>
          )}
          <ul className="list">
            {shown.map((e) => (
              <li key={e.id}>
                <button className="list-row" onClick={() => onOpen(e.id)}>
                  <span className="list-main">
                    <strong>{e.name}</strong>
                    <span className="muted">{e.target ?? "No target yet"}{e.lastDone ? ` · last ${day(e.lastDone)}` : ""}</span>
                  </span>
                  <span className="chev" aria-hidden="true">›</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function TargetForm({ id, t, onDone }: { id: string; t: Target | null; onDone: () => void }) {
  const s = (v: number | null | undefined) => (v == null ? "" : String(v));
  const [f, setF] = useState({ sets: s(t?.sets), repsMin: s(t?.repsMin), repsMax: s(t?.repsMax), weightKg: s(t?.weightKg), restS: s(t?.restS), stepKg: s(t?.stepKg) });
  const [msg, setMsg] = useState<string | null>(null);
  const num = (v: string) => (v.trim() === "" ? null : Number(v.replace(",", ".")));
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      await api(`/api/exercises/${id}/target`, { sets: num(f.sets), repsMin: num(f.repsMin), repsMax: num(f.repsMax) ?? num(f.repsMin), weightKg: num(f.weightKg), restS: num(f.restS), stepKg: num(f.stepKg) }, "PUT");
      onDone();
    } catch (err) {
      setMsg(errorText(err));
    }
  };
  return (
    <form className="form" onSubmit={save}>
      <div className="form-row three">
        <label>Sets<input inputMode="numeric" value={f.sets} onChange={set("sets")} /></label>
        <label>Reps from<input inputMode="numeric" value={f.repsMin} onChange={set("repsMin")} /></label>
        <label>to<input inputMode="numeric" value={f.repsMax} onChange={set("repsMax")} /></label>
      </div>
      <div className="form-row three">
        <label>Weight kg<input inputMode="decimal" value={f.weightKg} onChange={set("weightKg")} /></label>
        <label>Rest s<input inputMode="numeric" value={f.restS} onChange={set("restS")} /></label>
        <label>Step kg<input inputMode="decimal" value={f.stepKg} onChange={set("stepKg")} placeholder="none" /></label>
      </div>
      <p className="muted small">Step: the weight goes up by this much once every set reaches the top of the range. Leave it empty for no automatic raise.</p>
      {msg && <p className="error">{msg}</p>}
      <div className="row">
        <button type="submit">Save target</button>
        <button type="button" className="secondary" onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

export function ExercisePage({ id, onBack, onAsk }: { id: string; onBack: () => void; onAsk: (draft: string) => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const load = () => api<Detail>(`/api/exercises/${id}`).then(setD, (e) => setError(errorText(e)));
  useEffect(() => {
    void load();
  }, [id]);
  if (error) return <p className="error">{error}</p>;
  if (!d) return <p className="muted">Loading…</p>;
  const t = d.target;
  return (
    <>
      <button className="link back-link" onClick={onBack}>‹ Strength</button>
      <section className="card">
        <div>
          <h2>{d.name}</h2>
          <p className="muted small">{[cap(d.category), d.equipment, d.focus].filter(Boolean).join(" · ")}{d.aliases.length ? ` · also ${d.aliases.join(", ")}` : ""}</p>
        </div>
        {editing ? (
          <TargetForm id={d.id} t={t} onDone={() => { setEditing(false); void load(); }} />
        ) : t ? (
          <div className="target-card">
            <span className="muted small">Current target</span>
            <strong className="target-text">{t.text}</strong>
            {t.next && <span className="small">Next: {t.next}</span>}
            {t.reason && <span className="muted small">{WHO[t.setBy] ?? t.setBy} · {day(t.at)}: {t.reason}</span>}
          </div>
        ) : (
          <p>No target yet.</p>
        )}
        {!editing && (
          <div className="row">
            <button className="secondary" onClick={() => setEditing(true)}>{t ? "Change target" : "Set a target"}</button>
            <button className="secondary" onClick={() => onAsk(`About ${d.name}: what should my next target be? `)}>Ask the coach</button>
          </div>
        )}
        {d.cues && (
          <div>
            <h3 className="small-head">How to</h3>
            <p className="cues">{d.cues}</p>
          </div>
        )}
        {d.notes && <p className="small">{d.notes}</p>}
      </section>

      {d.best && (
        <div className="stats">
          <div className="stat"><span className="stat-label">Best set</span><span className="stat-value">{[d.best.reps && `${d.best.reps} reps`, d.best.kg && `${d.best.kg} kg`].filter(Boolean).join(" × ")}</span><span className="stat-note">{day(d.best.date)}</span></div>
          {d.e1rm.length > 0 && <div className="stat"><span className="stat-label">Est. 1RM</span><span className="stat-value">{Math.max(...d.e1rm.map((x) => x.value))} kg</span><span className="stat-note">best so far</span></div>}
        </div>
      )}
      {d.e1rm.length > 0 && <LineChart title="Estimated 1RM" points={d.e1rm} unit="kg" digits={1} note="Best set of each session, Epley formula" />}

      <section className="card">
        <h2>Sessions</h2>
        {d.sessions.length ? (
          <ul className="list">
            {d.sessions.map((s, k) => (
              <li key={k} className="list-row static">
                <span className="list-main">
                  <strong>{day(s.date)}{s.title ? ` · ${s.title}` : ""}</strong>
                  <span className="muted">{s.sets.map((x) => `${x.reps ?? "?"}${x.kg ? ` × ${x.kg}` : ""}`).join(", ")}</span>
                </span>
                {s.volume > 0 && <span className="list-value small">{Math.round(s.volume).toLocaleString()} kg</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p>Not logged yet.</p>
        )}
      </section>

      {d.targetHistory.length > 0 && (
        <section className="card">
          <h2>How the target changed</h2>
          <ul className="list">
            {d.targetHistory.map((h, k) => (
              <li key={k} className="list-row static">
                <span className="list-main">
                  <strong>{h.text}</strong>
                  <span className="muted">{WHO[h.setBy] ?? h.setBy}{h.reason ? `: ${h.reason}` : ""}</span>
                </span>
                <span className="list-value small">{day(h.at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
