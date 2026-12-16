import { useEffect, useState, type ReactNode } from "react";
import { api, errorText } from "./api.ts";
import { BarChart, LineChart, Progress, sportColor, StackedWeeks } from "./charts.tsx";

export type Area = "training" | "strength" | "diet" | "health";

const shortDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
const weekday = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: "narrow" });
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function useData<T>(area: Area) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<T>(`/api/dashboard/${area}`).then(setData, (e) => setError(errorText(e)));
  }, [area]);
  return { data, error };
}

const ASK: Record<Area, string> = {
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
        {area === "training" && <Training />}
        {area === "strength" && <Strength />}
        {area === "diet" && <Diet />}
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

interface TrainingData {
  today: string;
  goals: { id: string; title: string; deadline: string | null }[];
  week: { sessions: number; minutes: number; plannedLeft: number; days: { date: string; done: { sport: string; title: string | null }[]; planned: { sport: string | null; title: string; status: string }[] }[] };
  upcoming: { id: string; date: string; sport: string | null; title: string; purpose: string | null; status: string; details: string | null; reason: string | null }[];
  weeks: { start: string; bySport: Record<string, number>; total: number }[];
  sports: string[];
  recent: { id: string; date: string; sport: string; title: string | null; minutes: number | null; km: number | null; avgHr: number | null; rpe: number | null; load: number | null }[];
  tests: { name: string; latest: { date: string; value: number; unit: string }; history: { date: string; value: number }[] }[];
}

function Training() {
  const { data: d, error } = useData<TrainingData>("training");
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Loading error={error} ready={!!d}>
      {() => (
        <>
          <div className="stats">
            <Stat label="This week" value={`${d!.week.sessions} ${d!.week.sessions === 1 ? "session" : "sessions"}`} note={`${d!.week.minutes} min`} />
            <Stat label="Planned left" value={String(d!.week.plannedLeft)} note="this week" />
          </div>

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
                  </li>
                ))}
              </ul>
            </section>
          )}

          <StackedWeeks weeks={d!.weeks} sports={d!.sports} />

          <section className="card">
            <h2>Recent sessions</h2>
            {d!.recent.length ? (
              <ul className="list">
                {d!.recent.map((s) => (
                  <li key={s.id} className="list-row static">
                    <span className="swatch" style={{ background: sportColor(s.sport) }} aria-hidden="true" />
                    <span className="list-main">
                      <strong>{s.title ?? cap(s.sport)}</strong>
                      <span className="muted">
                        {[shortDate(s.date), s.minutes && `${s.minutes} min`, s.km && `${s.km} km`, s.avgHr && `${s.avgHr} bpm`, s.rpe && `RPE ${s.rpe}`].filter(Boolean).join(" · ")}
                      </span>
                    </span>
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
}

function Strength() {
  const { data: d, error } = useData<StrengthData>("strength");
  const [lift, setLift] = useState<string | null>(null);
  return (
    <Loading error={error} ready={!!d}>
      {() => {
        const withLoad = d!.lifts.filter((l) => l.e1rm);
        const chosen = withLoad.find((l) => l.exercise === lift) ?? withLoad[0];
        return (
          <>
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
  targets: { kcal: number | null; proteinG: number | null; carbsG: number | null; fatG: number | null; waterMl: number | null } | null;
  totals: { kcal: number; proteinG: number; carbsG: number; fatG: number; waterMl: number };
  meals: { id: string; at: string; name: string | null; description: string; kcal: number | null; proteinG: number | null }[];
  days: { date: string; kcal: number; proteinG: number; waterMl: number; activeKcal: number | null; logged: boolean }[];
}

function Diet() {
  const { data: d, error } = useData<DietData>("diet");
  return (
    <Loading error={error} ready={!!d}>
      {() => {
        const t = d!.targets;
        const left = t?.kcal ? t.kcal - d!.totals.kcal : null;
        return (
          <>
            <section className="card">
              <div className="row">
                <h2>Today</h2>
                {left != null && <span className="muted">{left >= 0 ? `${left.toLocaleString()} kcal left` : `${(-left).toLocaleString()} kcal over`}</span>}
              </div>
              <Progress label="Calories" value={d!.totals.kcal} target={t?.kcal ?? null} unit="kcal" />
              <Progress label="Protein" value={d!.totals.proteinG} target={t?.proteinG ?? null} unit="g" />
              <Progress label="Carbs" value={d!.totals.carbsG} target={t?.carbsG ?? null} unit="g" />
              <Progress label="Fat" value={d!.totals.fatG} target={t?.fatG ?? null} unit="g" />
              <Progress label="Water" value={d!.totals.waterMl} target={t?.waterMl ?? null} unit="ml" />
            </section>

            <section className="card">
              <h2>Meals today</h2>
              {d!.meals.length ? (
                <ul className="list">
                  {d!.meals.map((m) => (
                    <li key={m.id} className="list-row static">
                      <span className="list-main">
                        <strong>{m.name ? cap(m.name) : "Meal"}</strong>
                        <span className="muted">{m.description}</span>
                      </span>
                      <span className="list-value">{m.kcal != null ? `${m.kcal} kcal` : ""}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">Nothing logged yet today. Tell the coach what you eat, or send a photo.</p>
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
  series: { hrv: S; restingHr: S; sleepH: S; sleepScore: S; bodyBattery: S; readiness: S; weightKg: S };
  latest: Record<string, { date: string; value: number } | null>;
  avg7: Record<string, number | null>;
  readinessNote: string | null;
}

function Health() {
  const { data: d, error } = useData<HealthData>("health");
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
            <LineChart title="HRV overnight" points={d!.series.hrv} unit="ms" avg={A.hrv} note="Last 30 days" />
            <LineChart title="Resting heart rate" points={d!.series.restingHr} unit="bpm" avg={A.restingHr} />
            <LineChart title="Sleep" points={d!.series.sleepH} unit="h" digits={1} avg={A.sleepH} />
            <LineChart title="Weight" points={d!.series.weightKg} unit="kg" digits={1} />
          </>
        );
      }}
    </Loading>
  );
}
