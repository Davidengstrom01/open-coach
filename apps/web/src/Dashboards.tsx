import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, errorText } from "./api.ts";
import { BarChart, LineChart, Progress, sportColor, StackedWeeks } from "./charts.tsx";
import { onQueueChange, pendingCount, quickLog } from "./quicklog.ts";
import { Session } from "./Session.tsx";
import { ExerciseList, ExercisePage } from "./Exercises.tsx";

export type Area = "goals" | "training" | "strength" | "diet" | "health";

const shortDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
const weekday = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: "narrow" });
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function useData<T>(area: Area, query = "") {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    api<T>(`/api/dashboard/${area}${query}`).then(setData, (e) => setError(errorText(e)));
  }, [area, query, n]);
  return { data, error, reload: () => setN((x) => x + 1) };
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const showResult = (r: { value: number; unit: string }) => (r.unit === "s" ? mmss(r.value) : `${r.value} ${r.unit}`);

const ASK: Record<Area, string> = {
  goals: "About my goals: ",
  training: "About my training: ",
  strength: "About my strength progress: ",
  diet: "About my food today: ",
  health: "About my recovery: ",
};

export function Dashboard({ area, onBack, onAsk }: { area: Area; onBack: () => void; onAsk: (draft: string) => void }) {
  const title = cap(area);
  return (
    <div className="dash">
      <header className="dash-head">
        <button className="icon" aria-label="Back to the chat" onClick={onBack}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 6l-6 6 6 6" />
          </svg>
        </button>
        <h1>{title}</h1>
      </header>
      <div className="dash-body">
        {area === "goals" && <Goals onAsk={onAsk} />}
        {area === "training" && <Training />}
        {area === "strength" && <Strength onAsk={onAsk} />}
        {area === "diet" && <Diet onAsk={onAsk} />}
        {area === "health" && <Health />}
      </div>
      <div className="dash-ask">
        <button className="ask" onClick={() => onAsk(ASK[area])}>
          Ask the coach about this
        </button>
      </div>
    </div>
  );
}

function Loading({ error, children, ready }: { error: string | null; ready: boolean; children: () => ReactNode }) {
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!ready) return <p className="muted">Loading…</p>;
  return <>{children()}</>;
}

function Stat({ label, value, note }: { label: string; value: string; note?: string | null }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {note && <span className="stat-note">{note}</span>}
    </div>
  );
}

// ---------- Training ----------

interface GoalResult {
  name: string;
  latest: { date: string; value: number; unit: string };
  first: { date: string; value: number; unit: string };
  count: number;
}

interface EventItem { id: string; name: string; date: string; sport: string | null; priority: string; format: string | null; location?: string | null; target: string | null; result: string | null; status: string; notes?: string | null; daysTo?: number }
interface SeasonData {
  name: string;
  startsOn: string;
  endsOn: string;
  focus: string | null;
  isCurrent: boolean;
  phase: { name: string; kind: string; focus: string | null; week: number; weeks: number; endsOn: string; weeklyHours: number | null } | null;
  phases: { name: string; kind: string; startsOn: string; endsOn: string; focus: string | null }[];
}
interface TrainingData {
  today: string;
  review: { at: string; content: string } | null;
  goals: { id: string; title: string; horizon: string; deadline: string | null; tests: string[]; metrics: string[]; results: GoalResult[] }[];
  loadWeeks: { start: string; load: number; km: number }[];
  week: { sessions: number; minutes: number; plannedLeft: number; days: { date: string; done: { sport: string; title: string | null }[]; planned: { sport: string | null; title: string; status: string }[] }[] };
  upcoming: { id: string; date: string; sport: string | null; title: string; purpose: string | null; status: string; details: string | null; reason: string | null; watch: { status: "ready" | "sent"; name: string; minutes: number; warnings: string[] } | null }[];
  weeks: { start: string; bySport: Record<string, number>; total: number }[];
  sports: string[];
  recent: { id: string; hasRoute: boolean; date: string; sport: string; title: string | null; minutes: number | null; km: number | null; avgHr: number | null; rpe: number | null; load: number | null }[];
  tests: { name: string; latest: { date: string; value: number; unit: string }; history: { date: string; value: number }[] }[];
}

function WatchButton({ id, watch, onDone }: { id: string; watch: NonNullable<TrainingData["upcoming"][number]["watch"]>; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      onDone();
    } catch (e) {
      setMsg(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="watch-row">
      <span className="muted small">
        Watch workout: {watch.name}
        {watch.minutes ? ` · ~${watch.minutes} min` : ""}
        {watch.warnings.length ? ` · ${watch.warnings.join(", ")}` : ""}
      </span>
      {watch.status === "sent" ? (
        <span className="row">
          <span className="small on-watch">On your watch</span>
          <button className="link" disabled={busy} onClick={() => void run(() => api(`/api/garmin/workouts/${id}`, undefined, "DELETE"))}>Remove</button>
        </span>
      ) : (
        <button className="secondary small-btn" disabled={busy} onClick={() => void run(() => api(`/api/garmin/workouts/${id}/send`, {}))}>
          {busy ? "Sending…" : "Send to watch"}
        </button>
      )}
      {msg && <span className="error small">{msg}</span>}
    </div>
  );
}

/** "1 Nov", or "1 Nov 2027" when asked for the year. */
const dayMonth = (d: string, year = false) => new Date(`${d}T12:00:00`).toLocaleDateString([], { day: "numeric", month: "short", ...(year && { year: "numeric" }) });
const dayNum = (d: string) => Date.parse(`${d}T12:00:00Z`) / 86_400_000;
const countdown = (n: number) => (n === 0 ? "today" : n === 1 ? "tomorrow" : n < 21 ? `in ${n} days` : `in ${Math.round(n / 7)} weeks`);

/** The season as a bar of phases with today and the events marked; the list below is its table view. */
function Season({ s, events, today }: { s: SeasonData; events: EventItem[]; today: string }) {
  const start = dayNum(s.startsOn);
  const span = dayNum(s.endsOn) - start + 1;
  const pct = (d: string) => Math.min(100, Math.max(0, ((dayNum(d) - start) / span) * 100));
  const inSeason = events.filter((e) => e.date >= s.startsOn && e.date <= s.endsOn);
  return (
    <section className="card">
      <div className="row">
        <h2>{s.name}</h2>
        <span className="muted small">{dayMonth(s.startsOn, true)} – {dayMonth(s.endsOn, true)}</span>
      </div>
      {s.phase ? (
        <p>
          <strong className="ink">{s.phase.name}</strong> · week {s.phase.week} of {s.phase.weeks}
          {s.phase.weeklyHours ? ` · about ${s.phase.weeklyHours} h/week` : ""}
          {s.phase.focus ? <><br />{s.phase.focus}</> : null}
        </p>
      ) : (
        <p>{s.isCurrent ? "No phase set for today. Ask the coach to plan the phases." : `Starts ${shortDate(s.startsOn)}.`}{s.focus ? ` ${s.focus}` : ""}</p>
      )}
      {s.phases.length > 0 && (
        <div className="season-bar" role="img" aria-label={`Season phases: ${s.phases.map((p) => p.name).join(", ")}`}>
          <div className="season-events">
            {inSeason.map((e) => (
              <span key={e.id} className={`season-event p${e.priority}`} style={{ left: `${pct(e.date)}%` }} title={`${e.name} · ${shortDate(e.date)} · ${e.priority}`}>
                {e.priority}
              </span>
            ))}
          </div>
          <div className="season-phases">
            {s.phases.map((p) => {
              const current = s.phase?.name === p.name && p.startsOn <= today && p.endsOn >= today;
              return (
                <span
                  key={p.startsOn}
                  className={`season-phase${current ? " current" : ""}`}
                  style={{ left: `${pct(p.startsOn)}%`, width: `calc(${pct(p.endsOn) - pct(p.startsOn) + 100 / span}% - 2px)` }}
                  title={`${p.name}: ${shortDate(p.startsOn)} – ${shortDate(p.endsOn)}`}
                >
                  {p.name}
                </span>
              );
            })}
            {s.isCurrent && <span className="season-today" style={{ left: `${pct(today)}%` }} aria-hidden="true" />}
          </div>
        </div>
      )}
      {s.phases.length > 0 && (
        <ul className="list phases">
          {s.phases.map((p) => (
            <li key={p.startsOn} className={s.phase?.name === p.name ? "current" : ""}>
              <span>{p.name}{p.focus ? <span className="muted"> · {p.focus}</span> : null}</span>
              <span className="muted small nowrap">{p.startsOn === p.endsOn ? dayMonth(p.startsOn) : `${dayMonth(p.startsOn)} – ${dayMonth(p.endsOn)}`}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Events({ events, past, onEdit }: { events: EventItem[]; past: EventItem[]; onEdit: (e: EventItem | null) => void }) {
  return (
    <section className="card">
      <div className="row">
        <h2>Events</h2>
        <button className="link" onClick={() => onEdit(null)}>+ Add event</button>
      </div>
      {!events.length && !past.length && <p>Add the races, competitions, matches or test days you're training for. The coach plans around them.</p>}
      <ul className="list">
        {events.map((e) => (
          <li key={e.id} className="event" role="button" tabIndex={0} onClick={() => onEdit(e)} onKeyDown={(k) => k.key === "Enter" && onEdit(e)}>
            <span className={`prio p${e.priority}`} aria-label={`Priority ${e.priority}`}>{e.priority}</span>
            <span className="list-main">
              <strong>{e.name}</strong>
              <span className="muted">{[e.format, e.target && `target ${e.target}`].filter(Boolean).join(" · ")}</span>
            </span>
            <span className="list-value">
              {shortDate(e.date)}
              <span className="muted small">{countdown(e.daysTo ?? 0)}</span>
            </span>
          </li>
        ))}
        {past.map((e) => (
          <li key={e.id} className="event past" role="button" tabIndex={0} onClick={() => onEdit(e)} onKeyDown={(k) => k.key === "Enter" && onEdit(e)}>
            <span className={`prio p${e.priority}`} aria-label={`Priority ${e.priority}`}>{e.priority}</span>
            <span className="list-main">
              <strong>{e.name}</strong>
              <span className="muted">{e.result ?? (e.status === "planned" ? "Tell the coach how it went" : e.status.toUpperCase())}</span>
            </span>
            <span className="list-value muted small">{shortDate(e.date)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------- Goals ----------

interface Target { source: string; name?: string; value?: number; unit: string; direction: "up" | "down"; baseline?: number }
interface GoalItem {
  id: string;
  title: string;
  sport: string | null;
  horizon: string;
  status: string;
  deadline: string | null;
  tests: string[];
  progress: {
    target: Target;
    weekly: boolean;
    points: { date: string; value: number }[];
    baseline: { date: string; value: number } | null;
    latest: { date: string; value: number } | null;
    fraction: number | null;
    expectedFraction: number | null;
    status: "achieved" | "ahead" | "on_track" | "behind" | "no_data" | "no_target";
  } | null;
}
interface GoalsData { today: string; goals: GoalItem[]; season: SeasonData | null; events: EventItem[]; pastEvents: EventItem[] }

/** Seconds as m:ss or h:mm:ss; everything else with its unit. */
export function showValue(v: number, unit: string) {
  if (unit === "s") {
    const t = Math.round(v);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
  }
  return `${Math.round(v * 10) / 10} ${unit}`;
}

const STATUS: Record<string, string> = { achieved: "Achieved", ahead: "Ahead of pace", on_track: "On track", behind: "Behind pace" };
const SOURCE_NAME: Record<string, string> = { test: "test", weight: "weight", e1rm: "estimated 1RM", weekly_km: "km per week", weekly_minutes: "minutes per week", weekly_sessions: "sessions per week" };

function GoalCard({ g, today, onAsk }: { g: GoalItem; today: string; onAsk: (draft: string) => void }) {
  const p = g.progress;
  const t = p?.target;
  const left = g.deadline ? Math.round((dayNum(g.deadline) - dayNum(today)) / 7) : null;
  const what = t ? `${t.name ? `${cap(t.name)}` : cap(SOURCE_NAME[t.source] ?? t.source)}${t.name && t.source !== "test" ? ` · ${SOURCE_NAME[t.source]}` : ""}` : "";
  const fr = p?.fraction != null ? Math.min(1, Math.max(0, p.fraction)) : null;
  return (
    <section className="card goal-card">
      <div className="goal-head">
        <h2>{g.title}</h2>
        <span className="goal-meta">
          {g.horizon === "long_term" && <span className="tag">Long-term</span>}
          {g.deadline && <span className="muted small">by {dayMonth(g.deadline, true)}{left != null && left >= 0 ? ` · ${left} weeks left` : ""}</span>}
        </span>
      </div>

      {!p || t?.value == null ? (
        <>
          <p>{p ? `Tracking ${what}, but there's no target number yet.` : "Not measurable yet: there's no number to track."}</p>
          <button className="secondary" onClick={() => onAsk(`Let's make my goal "${g.title}" measurable: what number should we track, and what's my target by when?`)}>
            Make it measurable
          </button>
        </>
      ) : (
        <>
          <p className="muted small">{what}{t!.direction === "down" ? " · lower is better" : ""}</p>
          <div className="goal-nums">
            <div><span className="muted small">Start</span><strong>{p.baseline ? showValue(p.baseline.value, t!.unit) : "–"}</strong></div>
            <div><span className="muted small">{p.weekly ? "Last week" : "Now"}</span><strong>{p.latest ? showValue(p.latest.value, t!.unit) : "–"}</strong></div>
            <div><span className="muted small">Target</span><strong>{showValue(t!.value!, t!.unit)}</strong></div>
          </div>
          {p.status === "no_data" ? (
            <p>
              No result yet.{" "}
              {t!.source === "test" ? `Log a ${t!.name} to see progress.` : t!.source === "weight" ? "Weigh in on the Health dashboard." : "It fills in as you train."}
            </p>
          ) : (
            <>
              {fr != null && (
                <div className="goal-progress" role="img" aria-label={`${Math.round(fr * 100)}% of the way${p.expectedFraction != null ? `, ${Math.round(p.expectedFraction * 100)}% expected by now` : ""}`}>
                  <div className="goal-track">
                    <div className="goal-fill" style={{ width: `${fr * 100}%` }} />
                    {p.expectedFraction != null && p.status !== "achieved" && <span className="goal-expected" style={{ left: `${p.expectedFraction * 100}%` }} />}
                  </div>
                  <div className="row small">
                    <span>{Math.round(fr * 100)}% of the way{p.expectedFraction != null && p.status !== "achieved" ? ` · ${Math.round(p.expectedFraction * 100)}% expected by now` : ""}</span>
                    {STATUS[p.status] && <span className={`status ${p.status}`}>{STATUS[p.status]}</span>}
                  </div>
                </div>
              )}
              {fr == null && STATUS[p.status] && <span className={`status ${p.status}`}>{STATUS[p.status]}</span>}
            </>
          )}
          {p.points.length > 0 &&
            (p.weekly ? (
              <BarChart title="Per week" points={p.points} unit={t!.unit} target={t!.value} weekly digits={t!.unit === "km" ? 1 : 0} note="Last 12 weeks; the last bar is this week so far" />
            ) : (
              <LineChart title="Results" points={p.points} unit={t!.unit} target={t!.value} format={t!.unit === "s" ? (v) => showValue(v, "s") : undefined} digits={1} />
            ))}
        </>
      )}
    </section>
  );
}

function EventForm({ e, today, onDone }: { e: EventItem | null; today: string; onDone: () => void }) {
  const [f, setF] = useState({
    name: e?.name ?? "",
    date: e?.date ?? "",
    sport: e?.sport ?? "",
    priority: e?.priority ?? "B",
    format: e?.format ?? "",
    location: e?.location ?? "",
    target: e?.target ?? "",
    result: e?.result ?? "",
    status: e?.status ?? "planned",
  });
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (ev: { target: { value: string } }) => setF({ ...f, [k]: ev.target.value });
  const past = f.date !== "" && f.date <= today;
  const save = async (ev: FormEvent) => {
    ev.preventDefault();
    setBusy(true);
    setMsg(null);
    const blank = (v: string) => (v.trim() ? v.trim() : null);
    const body = { name: f.name.trim(), date: f.date, sport: blank(f.sport), priority: f.priority, format: blank(f.format), location: blank(f.location), target: blank(f.target), result: blank(f.result), status: f.status };
    try {
      await api(e ? `/api/events/${e.id}` : "/api/events", body, e ? "PUT" : "POST");
      onDone();
    } catch (err) {
      setMsg(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!e || !confirm(`Delete ${e.name}?`)) return;
    await api(`/api/events/${e.id}`, undefined, "DELETE").then(onDone, (err) => setMsg(errorText(err)));
  };
  return (
    <section className="card">
      <h2>{e ? "Edit event" : "Add event"}</h2>
      <form className="form" onSubmit={save}>
        <label>Name<input required maxLength={120} value={f.name} onChange={set("name")} placeholder="e.g. Stockholm Marathon" /></label>
        <div className="form-row">
          <label>Date<input required type="date" value={f.date} onChange={set("date")} /></label>
          <label>
            Priority
            <select value={f.priority} onChange={set("priority")}>
              <option value="A">A · main target</option>
              <option value="B">B · important</option>
              <option value="C">C · tune-up</option>
            </select>
          </label>
        </div>
        <div className="form-row">
          <label>Sport<input maxLength={60} value={f.sport} onChange={set("sport")} placeholder="e.g. running" /></label>
          <label>Distance or format<input maxLength={120} value={f.format} onChange={set("format")} placeholder="e.g. 42.2 km" /></label>
        </div>
        <label>Target<input maxLength={120} value={f.target} onChange={set("target")} placeholder="e.g. under 3:30" /></label>
        <label>Where<input maxLength={120} value={f.location} onChange={set("location")} /></label>
        {(past || e?.result) && (
          <div className="form-row">
            <label>Result<input maxLength={120} value={f.result} onChange={set("result")} placeholder="e.g. 3:27:40" /></label>
            <label>
              Status
              <select value={f.status} onChange={set("status")}>
                <option value="planned">Planned</option>
                <option value="done">Done</option>
                <option value="dnf">DNF</option>
                <option value="dns">DNS</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </label>
          </div>
        )}
        {msg && <p className="error">{msg}</p>}
        <div className="row">
          <button type="submit" disabled={busy}>Save</button>
          <button type="button" className="secondary" onClick={onDone}>Cancel</button>
          {e && <button type="button" className="secondary danger" onClick={() => void remove()}>Delete</button>}
        </div>
      </form>
    </section>
  );
}

function Goals({ onAsk }: { onAsk: (draft: string) => void }) {
  const { data: d, error, reload } = useData<GoalsData>("goals");
  const [editing, setEditing] = useState<EventItem | null | undefined>(undefined);
  return (
    <Loading error={error} ready={!!d}>
      {() => {
        const active = d!.goals.filter((g) => g.status === "active");
        const longTerm = active.filter((g) => g.horizon === "long_term");
        const rest = active.filter((g) => g.horizon !== "long_term");
        const achieved = d!.goals.filter((g) => g.status === "achieved");
        return (
          <>
            {!active.length && (
              <section className="card">
                <h2>No goals yet</h2>
                <p>Tell the coach what you're aiming for. Goals with a number, like a time, a weight or a lift, get a progress card here.</p>
                <button onClick={() => onAsk("I'd like to set a goal: ")}>Set a goal with the coach</button>
              </section>
            )}
            {rest.map((g) => <GoalCard key={g.id} g={g} today={d!.today} onAsk={onAsk} />)}
            {editing !== undefined ? (
              <EventForm e={editing} today={d!.today} onDone={() => { setEditing(undefined); reload(); }} />
            ) : (
              <Events events={d!.events} past={d!.pastEvents} onEdit={setEditing} />
            )}
            {d!.season ? (
              <Season s={d!.season} events={d!.events} today={d!.today} />
            ) : (
              <section className="card">
                <h2>Season</h2>
                <p>No season planned yet. Add an event, then ask the coach to plan the season around it.</p>
                <button className="secondary" onClick={() => onAsk("Plan my season around my events: ")}>Plan a season with the coach</button>
              </section>
            )}
            {longTerm.length > 0 && (
              <>
                <h3 className="section-title">Long-term</h3>
                {longTerm.map((g) => <GoalCard key={g.id} g={g} today={d!.today} onAsk={onAsk} />)}
              </>
            )}
            {achieved.length > 0 && (
              <section className="card">
                <h2>Achieved</h2>
                <ul className="list">
                  {achieved.map((g) => (
                    <li key={g.id} className="list-row static">
                      <span className="list-main"><strong>{g.title}</strong></span>
                      <span className="list-value">{g.progress?.latest ? showValue(g.progress.latest.value, g.progress.target.unit) : ""}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        );
      }}
    </Loading>
  );
}

function Review({ review }: { review: NonNullable<TrainingData["review"]> }) {
  const [all, setAll] = useState(false);
  const long = review.content.length > 420;
  return (
    <section className="card">
      <div className="row">
        <h2>Weekly review</h2>
        <span className="muted small">{new Date(review.at).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}</span>
      </div>
      <p className="review">{long && !all ? `${review.content.slice(0, 400).trimEnd()}…` : review.content}</p>
      {long && <button className="link" onClick={() => setAll(!all)}>{all ? "Show less" : "Show all"}</button>}
    </section>
  );
}

function Training() {
  const { data: d, error, reload } = useData<TrainingData>("training");
  const [open, setOpen] = useState<string | null>(null);
  const [session, setSession] = useState<string | null>(null);
  useEffect(() => {
    if (session) document.querySelector(".dash-body")?.scrollTo({ top: 0 });
  }, [session]);
  if (session) return <Session id={session} onBack={() => setSession(null)} />;
  return (
    <Loading error={error} ready={!!d}>
      {() => (
        <>
          <div className="stats">
            <Stat label="This week" value={`${d!.week.sessions} ${d!.week.sessions === 1 ? "session" : "sessions"}`} note={`${d!.week.minutes} min`} />
            <Stat label="Planned left" value={String(d!.week.plannedLeft)} note="this week" />
          </div>

          {d!.review && <Review review={d!.review} />}

          <section className="card">
            <h2>This week</h2>
            <div className="week-strip">
              {d!.week.days.map((day) => {
                const done = day.done.length > 0;
                const plannedRest = day.planned.every((p) => p.sport === "rest") && day.planned.length > 0;
                const cls = done ? "day done" : plannedRest ? "day rest" : day.planned.length ? "day planned" : "day";
                const label = done ? day.done.map((s) => s.title ?? s.sport).join(", ") : day.planned.map((p) => p.title).join(", ") || "Nothing planned";
                return (
                  <div key={day.date} className={day.date === d!.today ? `${cls} today` : cls} title={label}>
                    <span>{weekday(day.date)}</span>
                    <i aria-label={done ? `${shortDate(day.date)}: done – ${label}` : `${shortDate(day.date)}: ${label}`} />
                  </div>
                );
              })}
            </div>
            <p className="muted small">Filled: done · outlined: planned · grey: rest</p>
          </section>

          {d!.upcoming.length > 0 && (
            <section className="card">
              <h2>Coming up</h2>
              <ul className="list">
                {d!.upcoming.map((p) => (
                  <li key={p.id}>
                    <button className="list-row" onClick={() => setOpen(open === p.id ? null : p.id)} aria-expanded={open === p.id}>
                      <span className="swatch" style={{ background: p.sport && p.sport !== "rest" ? sportColor(p.sport) : "#c9ccc6" }} aria-hidden="true" />
                      <span className="list-main">
                        <strong>{p.title}</strong>
                        <span className="muted">
                          {shortDate(p.date)}
                          {p.date === d!.today ? " · today" : ""}
                          {p.status !== "planned" ? ` · ${p.status}` : ""}
                          {p.reason ? ` · changed: ${p.reason}` : ""}
                        </span>
                      </span>
                    </button>
                    {open === p.id && p.details && <p className="details">{p.details}</p>}
                    {p.watch && <WatchButton id={p.id} watch={p.watch} onDone={reload} />}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <StackedWeeks weeks={d!.weeks} sports={d!.sports} />

          {d!.loadWeeks.some((w) => w.load > 0) && (
            <BarChart title="Training load per week" points={d!.loadWeeks.map((w) => ({ date: w.start, value: w.load }))} unit="load" weekly note="Garmin's training load, summed per week" />
          )}
          {d!.loadWeeks.some((w) => w.km > 0) && (
            <BarChart title="Distance per week" points={d!.loadWeeks.map((w) => ({ date: w.start, value: w.km }))} unit="km" weekly digits={1} note="All sports with a distance" />
          )}

          <section className="card">
            <h2>Recent sessions</h2>
            {d!.recent.length ? (
              <ul className="list">
                {d!.recent.map((s) => (
                  <li key={s.id}>
                    <button className="list-row" onClick={() => setSession(s.id)}>
                      <span className="swatch" style={{ background: sportColor(s.sport) }} aria-hidden="true" />
                      <span className="list-main">
                        <strong>{s.title ?? cap(s.sport)}</strong>
                        <span className="muted">
                          {[shortDate(s.date), s.minutes && `${s.minutes} min`, s.km && `${s.km} km`, s.avgHr && `${s.avgHr} bpm`, s.rpe && `RPE ${s.rpe}`].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                      {s.hasRoute && <span className="route-chip">Map</span>}
                      <span className="chev" aria-hidden="true">›</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No sessions yet. Tell the coach when you train.</p>
            )}
          </section>

          <section className="card">
            <h2>Tests and PBs</h2>
            {d!.tests.length ? (
              <ul className="list">
                {d!.tests.map((t) => (
                  <li key={t.name} className="list-row static">
                    <span className="list-main">
                      <strong>{t.name}</strong>
                      <span className="muted">{shortDate(t.latest.date)}{t.history.length > 1 ? ` · ${t.history.length} results` : ""}</span>
                    </span>
                    <span className="list-value">
                      {t.latest.unit === "s" ? `${Math.floor(t.latest.value / 60)}:${String(Math.round(t.latest.value % 60)).padStart(2, "0")}` : `${t.latest.value} ${t.latest.unit}`}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No tests logged yet. Tell the coach your result after a test, like "400 m in 6:12".</p>
            )}
          </section>
        </>
      )}
    </Loading>
  );
}

// ---------- Strength ----------

interface StrengthData {
  lifts: { exercise: string; best: { weightKg: number; reps: number; date: string } | null; e1rm: number | null; change4w: number | null; sets: number; history: { date: string; value: number }[] }[];
  lastSession: { date: string; title: string | null; exercises: { exercise: string; sets: { reps: number | null; weightKg: number | null }[] }[] } | null;
  volume: { start: string; kg: number; sets: number }[];
}

function Strength({ onAsk }: { onAsk: (draft: string) => void }) {
  const { data: d, error } = useData<StrengthData>("strength");
  const [lift, setLift] = useState<string | null>(null);
  const [exercise, setExercise] = useState<string | null>(null);
  useEffect(() => {
    document.querySelector(".dash-body")?.scrollTo({ top: 0 });
  }, [exercise]);
  if (exercise) return <ExercisePage id={exercise} onBack={() => setExercise(null)} onAsk={onAsk} />;
  return (
    <Loading error={error} ready={!!d}>
      {() => {
        const withLoad = d!.lifts.filter((l) => l.e1rm);
        const chosen = withLoad.find((l) => l.exercise === lift) ?? withLoad[0];
        return (
          <>
            <ExerciseList onOpen={setExercise} />
            {chosen ? (
              <>
                {withLoad.length > 1 && (
                  <div className="chips" role="group" aria-label="Lift">
                    {withLoad.map((l) => (
                      <button key={l.exercise} className={l === chosen ? "chip on" : "chip"} aria-pressed={l === chosen} onClick={() => setLift(l.exercise)}>
                        {cap(l.exercise)}
                      </button>
                    ))}
                  </div>
                )}
                <LineChart title={`${cap(chosen.exercise)}, estimated 1RM`} points={chosen.history} unit="kg" digits={1} note="Best set each session (Epley formula, sets of 10 reps or fewer)" />
              </>
            ) : (
              <section className="card">
                <h2>Estimated 1RM</h2>
                <p className="muted">Log sets with weights ("squat 3x5 at 100 kg") and your lifts' progress shows here.</p>
              </section>
            )}

            <section className="card">
              <h2>Lifts</h2>
              {d!.lifts.length ? (
                <div className="table-wrap">
                  <table className="lifts">
                    <thead>
                      <tr>
                        <th scope="col">Lift</th>
                        <th scope="col">Best set</th>
                        <th scope="col">e1RM</th>
                        <th scope="col">4 wk</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d!.lifts.map((l) => (
                        <tr key={l.exercise}>
                          <th scope="row">{cap(l.exercise)}</th>
                          <td>{l.best ? `${l.best.weightKg} × ${l.best.reps}` : `${l.sets} sets`}</td>
                          <td>{l.e1rm ? `${l.e1rm}` : "–"}</td>
                          <td className={l.change4w && l.change4w > 0 ? "up" : undefined}>{l.change4w == null ? "–" : `${l.change4w > 0 ? "+" : ""}${l.change4w}`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted">No strength sets logged yet.</p>
              )}
            </section>

            {d!.volume.some((v) => v.kg > 0) && (
              <BarChart title="Volume per week" points={d!.volume.map((v) => ({ date: v.start, value: v.kg }))} unit="kg" weekly note="Reps × weight, all lifts, warm-ups left out" />
            )}

            {d!.lastSession && (
              <section className="card">
                <h2>Last session · {shortDate(d!.lastSession.date)}</h2>
                <ul className="list">
                  {d!.lastSession.exercises.map((e) => (
                    <li key={e.exercise} className="list-row static">
                      <span className="list-main">
                        <strong>{cap(e.exercise)}</strong>
                        <span className="muted">{summarizeSets(e.sets)}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        );
      }}
    </Loading>
  );
}

function summarizeSets(sets: { reps: number | null; weightKg: number | null }[]) {
  const same = sets.every((s) => s.reps === sets[0]!.reps && s.weightKg === sets[0]!.weightKg);
  const one = (s: { reps: number | null; weightKg: number | null }) => `${s.reps ?? "?"}${s.weightKg ? ` @ ${s.weightKg} kg` : ""}`;
  return same ? `${sets.length} × ${one(sets[0]!)}` : sets.map(one).join(", ");
}

// ---------- Diet ----------

interface DietData {
  today: string;
  date: string;
  usual: { mealId: string; name: string | null; description: string; kcal: number | null; proteinG: number | null; times: number }[];
  targets: { kcal: number | null; proteinG: number | null; carbsG: number | null; fatG: number | null; waterMl: number | null } | null;
  totals: { kcal: number; proteinG: number; carbsG: number; fatG: number; waterMl: number };
  meals: { id: string; at: string; name: string | null; description: string; kcal: number | null; proteinG: number | null; nutritionSource: string | null }[];
  days: { date: string; kcal: number; proteinG: number; waterMl: number; activeKcal: number | null; logged: boolean }[];
}

function QuickLog({ usual, onLogged }: { usual: DietData["usual"]; onLogged: () => void }) {
  const [pending, setPending] = useState(pendingCount());
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => onQueueChange(() => setPending(pendingCount())), []);
  const tap = async (draft: Parameters<typeof quickLog>[0], label: string) => {
    const sent = await quickLog(draft);
    setNote(sent ? `Logged ${label}` : `Saved ${label}; it's sent when you're back online`);
    if (sent) onLogged();
  };
  return (
    <section className="card">
      <h2>Quick log</h2>
      <div className="chips">
        <button className="chip" onClick={() => void tap({ kind: "water", ml: 250 }, "250 ml water")}>+ 250 ml water</button>
        <button className="chip" onClick={() => void tap({ kind: "water", ml: 500 }, "500 ml water")}>+ 500 ml water</button>
      </div>
      {usual.length > 0 && (
        <>
          <p className="muted small">Your usual meals</p>
          <div className="chips">
            {usual.map((m) => (
              <button key={m.mealId} className="chip usual" onClick={() => void tap({ kind: "meal", mealId: m.mealId }, m.name ?? "meal")} title={m.description}>
                {m.description.length > 34 ? `${m.description.slice(0, 32)}…` : m.description}
                {m.kcal != null && <span className="muted"> · {m.kcal}</span>}
              </button>
            ))}
          </div>
        </>
      )}
      {(note || pending > 0) && <p className="muted small">{note}{pending > 0 ? ` · ${pending} waiting to send` : ""}</p>}
    </section>
  );
}

interface FoodMatch { id: number; name: string; name_en: string | null; per_100g: { kcal: number | null; protein_g: number | null; carbs_g: number | null; fat_g: number | null } }

const SOURCE: Record<string, string> = { livsmedelsverket: "Livsmedelsverket", label: "from label", estimate: "estimate" };

/** Search Livsmedelsverket's food database; tapping a food starts a message to the coach. */
function FoodLookup({ onAsk }: { onAsk: (draft: string) => void }) {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<{ available: boolean; matches: FoodMatch[] } | null>(null);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return setRes(null);
    const t = setTimeout(() => {
      api<{ available: boolean; matches: FoodMatch[] }>(`/api/foods?q=${encodeURIComponent(term)}`).then(setRes, () => setRes(null));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);
  const r = (v: number | null) => (v == null ? "–" : String(Math.round(v)));
  return (
    <section className="card">
      <h2>Look up food</h2>
      <input className="search" type="search" placeholder="e.g. kvarg, ris kokt, banan" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search foods" />
      {res && !res.available && <p className="muted small">The food database is still downloading. Try again in a minute.</p>}
      {res?.available && res.matches.length === 0 && <p className="muted small">No match. Try a shorter or Swedish name; the coach can still estimate it.</p>}
      {res?.matches.length ? (
        <>
          <ul className="list">
            {res.matches.map((m) => (
              <li key={m.id}>
                <button className="list-row" onClick={() => onAsk(`I had 100 g ${m.name}`)}>
                  <span className="list-main">
                    <strong>{m.name}</strong>
                    <span className="muted">{r(m.per_100g.protein_g)} g protein · {r(m.per_100g.carbs_g)} g carbs · {r(m.per_100g.fat_g)} g fat</span>
                  </span>
                  <span className="list-value">{r(m.per_100g.kcal)} kcal</span>
                </button>
              </li>
            ))}
          </ul>
          <p className="muted small">Per 100 g, from Livsmedelsverket. Tap one to log it with the coach.</p>
        </>
      ) : null}
    </section>
  );
}

function Diet({ onAsk }: { onAsk: (draft: string) => void }) {
  const [day, setDay] = useState<string | null>(null);
  const { data: d, error, reload } = useData<DietData>("diet", day ? `?date=${day}` : "");
  return (
    <Loading error={error} ready={!!d}>
      {() => {
        const t = d!.targets;
        const isToday = d!.date === d!.today;
        const left = t?.kcal ? t.kcal - d!.totals.kcal : null;
        const step = (n: number) => {
          const x = new Date(`${d!.date}T12:00:00Z`);
          x.setUTCDate(x.getUTCDate() + n);
          const next = x.toISOString().slice(0, 10);
          setDay(next >= d!.today ? null : next);
        };
        return (
          <>
            <div className="day-nav">
              <button className="icon" aria-label="Previous day" onClick={() => step(-1)}>‹</button>
              <strong>{isToday ? "Today" : shortDate(d!.date)}</strong>
              <button className="icon" aria-label="Next day" onClick={() => step(1)} disabled={isToday}>›</button>
            </div>

            {isToday && <QuickLog usual={d!.usual} onLogged={reload} />}
            {isToday && <FoodLookup onAsk={onAsk} />}

            <section className="card">
              <div className="row">
                <h2>{isToday ? "Today" : "That day"}</h2>
                {left != null && <span className="muted">{left >= 0 ? `${left.toLocaleString()} kcal ${isToday ? "left" : "under"}` : `${(-left).toLocaleString()} kcal over`}</span>}
              </div>
              <Progress label="Calories" value={d!.totals.kcal} target={t?.kcal ?? null} unit="kcal" />
              <Progress label="Protein" value={d!.totals.proteinG} target={t?.proteinG ?? null} unit="g" />
              <Progress label="Carbs" value={d!.totals.carbsG} target={t?.carbsG ?? null} unit="g" />
              <Progress label="Fat" value={d!.totals.fatG} target={t?.fatG ?? null} unit="g" />
              <Progress label="Water" value={d!.totals.waterMl} target={t?.waterMl ?? null} unit="ml" />
            </section>

            <section className="card">
              <h2>{isToday ? "Meals today" : "Meals"}</h2>
              {d!.meals.length ? (
                <ul className="list">
                  {d!.meals.map((m) => (
                    <li key={m.id} className="list-row static">
                      <span className="list-main">
                        <strong>{m.name ? cap(m.name) : "Meal"}</strong>
                        <span className="muted">{m.description}{m.nutritionSource && SOURCE[m.nutritionSource] ? ` · ${SOURCE[m.nutritionSource]}` : ""}</span>
                      </span>
                      <span className="list-value">{m.kcal != null ? `${m.kcal} kcal` : ""}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">{isToday ? "Nothing logged yet today. Tap a usual meal above, or tell the coach what you eat." : "Nothing logged that day."}</p>
              )}
            </section>

            <BarChart
              title="Calories per day"
              points={d!.days.map((x) => ({ date: x.date, value: x.kcal, missing: !x.logged }))}
              unit="kcal"
              target={t?.kcal}
              note="Last 14 days; gaps: nothing logged"
            />
            <BarChart title="Protein per day" points={d!.days.map((x) => ({ date: x.date, value: x.proteinG, missing: !x.logged }))} unit="g" target={t?.proteinG} />
            <BarChart title="Water per day" points={d!.days.map((x) => ({ date: x.date, value: x.waterMl, missing: x.waterMl === 0 }))} unit="ml" target={t?.waterMl} />
          </>
        );
      }}
    </Loading>
  );
}

// ---------- Health ----------

type S = { date: string; value: number }[];
interface HealthData {
  today: string;
  hrvBaseline: { low: number; high: number } | null;
  series: { hrv: S; restingHr: S; sleepH: S; sleepScore: S; bodyBattery: S; readiness: S; weightKg: S; steps: S };
  latest: Record<string, { date: string; value: number } | null>;
  avg7: Record<string, number | null>;
  readinessNote: string | null;
}

function WeightEntry({ onLogged }: { onLogged: () => void }) {
  const [kg, setKg] = useState("");
  const [note, setNote] = useState<string | null>(null);
  return (
    <form
      className="card weight-entry"
      onSubmit={async (e) => {
        e.preventDefault();
        const v = Number(kg.replace(",", "."));
        if (!(v >= 20 && v <= 400)) return setNote("Enter your weight in kg, e.g. 82.6");
        const sent = await quickLog({ kind: "weight", kg: v });
        setKg("");
        setNote(sent ? `Logged ${v} kg` : `Saved ${v} kg; it's sent when you're back online`);
        if (sent) onLogged();
      }}
    >
      <label>
        Weigh-in (kg)
        <input inputMode="decimal" value={kg} onChange={(e) => setKg(e.target.value)} placeholder="82.6" />
      </label>
      <button disabled={!kg.trim()}>Save</button>
      {note && <p className="muted small">{note}</p>}
    </form>
  );
}

function Health() {
  const { data: d, error, reload } = useData<HealthData>("health");
  return (
    <Loading error={error} ready={!!d}>
      {() => {
        const L = d!.latest;
        const A = d!.avg7;
        const vs = (k: string, unit: string) => (A[k] != null ? `7-day avg ${A[k]} ${unit}` : null);
        const v = (k: string, digits = 0) => (L[k] ? L[k]!.value.toFixed(digits) : "–");
        return (
          <>
            <div className="stats">
              <Stat label="Sleep" value={L.sleepH ? `${v("sleepH", 1)} h` : "–"} note={L.sleepScore ? `score ${v("sleepScore")}` : null} />
              <Stat label="HRV" value={L.hrv ? `${v("hrv")} ms` : "–"} note={vs("hrv", "ms")} />
              <Stat label="Resting HR" value={L.restingHr ? `${v("restingHr")} bpm` : "–"} note={vs("restingHr", "bpm")} />
              <Stat label="Readiness" value={v("readiness")} note={d!.readinessNote ?? (L.bodyBattery ? `Body Battery ${v("bodyBattery")}` : null)} />
              <Stat label="Weight" value={L.weightKg ? `${v("weightKg", 1)} kg` : "–"} note={L.weightKg ? shortDate(L.weightKg.date) : null} />
              <Stat label="Body Battery" value={v("bodyBattery")} note="at wake" />
            </div>
            <WeightEntry onLogged={reload} />
            <LineChart title="HRV overnight" points={d!.series.hrv} unit="ms" avg={A.hrv} band={d!.hrvBaseline} bandLabel="Garmin's normal range" note="Last 30 days" />
            <LineChart title="Training readiness" points={d!.series.readiness} unit="" avg={A.readiness} />
            <LineChart title="Body Battery at wake" points={d!.series.bodyBattery} unit="" avg={A.bodyBattery} />
            <LineChart title="Resting heart rate" points={d!.series.restingHr} unit="bpm" avg={A.restingHr} />
            <LineChart title="Sleep" points={d!.series.sleepH} unit="h" digits={1} avg={A.sleepH} />
            <LineChart title="Weight" points={d!.series.weightKg} unit="kg" digits={1} />
            <BarChart title="Steps" points={d!.series.steps} unit="steps" />
          </>
        );
      }}
    </Loading>
  );
}
