import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Rich } from "./format.tsx";
import { api, ApiError, errorText } from "./api.ts";
import type { Area } from "./Dashboards.tsx";
import { shrinkPhoto } from "./photo.ts";

interface Msg {
  id: number;
  role: "user" | "assistant" | "receipt";
  text: string;
  at: string;
  auditId?: string;
  undone?: boolean;
  pending?: boolean;
  imageId?: string;
  /** Local preview while the photo is uploading. */
  localImage?: string;
  kind?: "followup_am" | "followup_pm" | "reminder" | "weekly_review";
  action?: { type: "send_workout"; plannedSessionId: string; sent: boolean } | { type: "joint"; jointId: string; status: string };
}

const KIND_LABEL = { followup_am: "Morning plan", followup_pm: "Evening follow-up", reminder: "Reminder", weekly_review: "Weekly review" } as const;

interface Today {
  diet: { kcal: number; kcalTarget: number | null; proteinG: number; proteinTarget: number | null; waterMl: number; waterTarget: number | null };
  training: { sessions7d: number; minutes7d: number };
  strength: { sessions7d: number; lastDate: string | null };
  health: { weightKg: number | null; restingHr: number | null; hrvMs: number | null; sleepH: number | null };
  goals: { total: number; measured: number; onTrack: number; nextEvent: { name: string; daysTo: number; priority: string } | null };
  friends: { count: number; requests: number };
}

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
const pct = (v: number, t: number | null) => (t ? `${Math.min(100, Math.round((v / t) * 100))}%` : "0%");

function Tiles({ today, onOpen }: { today: Today | null; onOpen: (a: Area) => void }) {
  const t = today;
  const g = t?.goals;
  const until = (n: number) => (n === 0 ? "today" : n < 21 ? `in ${n} days` : `in ${Math.round(n / 7)} weeks`);
  const tiles: { area: Area; name: string; value: string; note: string; bar: string | null }[] = [
    {
      area: "goals",
      name: "Goals",
      value: g?.nextEvent ? until(g.nextEvent.daysTo) : g?.measured ? `${g.onTrack} of ${g.measured} on track` : g ? `${g.total} ${g.total === 1 ? "goal" : "goals"}` : "–",
      note: g?.nextEvent ? g.nextEvent.name : g?.measured ? "measurable goals" : g?.total ? "tap to make them measurable" : "set one with the coach",
      bar: null,
    },
    { area: "training", name: "This week", value: t ? `${t.training.sessions7d} ${t.training.sessions7d === 1 ? "session" : "sessions"}` : "–", note: t ? `${t.training.minutes7d} min` : "", bar: null },
    {
      area: "strength",
      name: "Strength",
      value: t ? `${t.strength.sessions7d} this week` : "–",
      note: t?.strength.lastDate ? `last ${new Date(`${t.strength.lastDate}T12:00:00`).toLocaleDateString([], { weekday: "short", day: "numeric" })}` : "",
      bar: null,
    },
    {
      area: "diet",
      name: "Diet",
      value: t ? `${t.diet.kcal.toLocaleString()} kcal` : "–",
      note: t ? `${t.diet.proteinG} g protein · ${(t.diet.waterMl / 1000).toFixed(1)} L` : "",
      bar: t ? pct(t.diet.kcal, t.diet.kcalTarget) : null,
    },
    {
      area: "health",
      name: "Health",
      value: t?.health.weightKg ? `${t.health.weightKg} kg` : t?.health.restingHr ? `RHR ${t.health.restingHr}` : "–",
      note: [t?.health.sleepH && `${t.health.sleepH} h sleep`, t?.health.hrvMs && `HRV ${t.health.hrvMs}`].filter(Boolean).join(" · "),
      bar: null,
    },
    {
      area: "friends",
      name: "Friends",
      value: t ? `${t.friends.count} ${t.friends.count === 1 ? "friend" : "friends"}` : "–",
      note: t?.friends.requests ? `${t.friends.requests} new ${t.friends.requests === 1 ? "request" : "requests"}` : "train together",
      bar: null,
    },
  ];
  return (
    <div className="tiles" aria-label="Today">
      {tiles.map((x) => (
        <button key={x.name} className="tile" onClick={() => onOpen(x.area)}>
          <span className="tile-name">{x.name}</span>
          <span className="tile-value">{x.value}</span>
          {x.bar !== null && (
            <div className="bar">
              <div style={{ width: x.bar }} />
            </div>
          )}
          <span className="tile-note">{x.note}</span>
        </button>
      ))}
    </div>
  );
}

export function Chat({ onSettings, onOpen, draft }: { onSettings: () => void; onOpen: (a: Area) => void; draft?: string }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [today, setToday] = useState<Today | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!draft) return;
    setText(draft);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(draft.length, draft.length);
    });
  }, [draft]);
  const stick = useRef(true);

  const loadToday = useCallback(() => {
    api<Today>("/api/today").then(setToday).catch(() => {});
  }, []);

  useEffect(() => {
    api<{ messages: Msg[]; hasMore: boolean }>("/api/chat/messages")
      .then((r) => {
        setMsgs(r.messages);
        setHasMore(r.hasMore);
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => setLoaded(true));
    loadToday();
  }, [loadToday]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [msgs, sending]);

  const lastId = useRef(0);
  lastId.current = msgs.filter((m) => m.id > 0).at(-1)?.id ?? lastId.current;
  const sendingRef = useRef(false);
  sendingRef.current = sending;

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "visible" || sendingRef.current || !lastId.current) return;
      api<{ messages: Msg[] }>(`/api/chat/messages?after=${lastId.current}`)
        .then((r) => {
          if (!r.messages.length) return;
          stick.current = true;
          setMsgs((m) => [...m, ...r.messages.filter((x) => !m.some((y) => y.id === x.id))]);
          loadToday();
        })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", refresh);
    const onSw = (e: MessageEvent) => e.data?.type === "refresh" && refresh();
    navigator.serviceWorker?.addEventListener("message", onSw);
    const timer = setInterval(refresh, 60_000);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      navigator.serviceWorker?.removeEventListener("message", onSw);
      clearInterval(timer);
    };
  }, [loadToday]);

  const loadEarlier = async () => {
    const el = listRef.current!;
    const prevHeight = el.scrollHeight;
    const r = await api<{ messages: Msg[]; hasMore: boolean }>(`/api/chat/messages?before=${msgs[0]!.id}`);
    stick.current = false;
    setMsgs((m) => [...r.messages, ...m]);
    setHasMore(r.hasMore);
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight - prevHeight;
    });
  };

  const pickPhoto = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      setPhoto(await shrinkPhoto(file));
    } catch {
      setError("Couldn't read that photo. Try another one.");
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const t = text.trim();
    const img = photo;
    if ((!t && !img) || sending) return;
    setText("");
    setPhoto(null);
    setError(null);
    setSending(true);
    stick.current = true;
    const temp: Msg = { id: -Date.now(), role: "user", text: t, at: new Date().toISOString(), pending: true, ...(img && { localImage: img }) };
    setMsgs((m) => [...m, temp]);
    try {
      const r = await api<{ messages: Msg[] }>("/api/chat", { text: t, tz: TZ, ...(img && { image: img }) });
      setMsgs((m) => [...m.filter((x) => x.id !== temp.id), ...r.messages]);
      loadToday();
    } catch (err) {
      const saved = err instanceof ApiError ? (err.data?.messages as Msg[] | undefined) : undefined;
      setMsgs((m) => [...m.filter((x) => x.id !== temp.id), ...(saved ?? [{ ...temp, pending: false }])]);
      if (!saved) {
        setText(t);
        if (img) setPhoto(img);
      }
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  const [sending2, setSending2] = useState<string | null>(null);
  const [jointPlan, setJointPlan] = useState<Record<string, { plan: string; yourPart: string | null }>>({});
  const answerJoint = async (m: Msg, accept: boolean) => {
    if (m.action?.type !== "joint") return;
    const id = m.action.jointId;
    setSending2(id);
    setError(null);
    try {
      const r = await api<{ status: string }>(`/api/joint/${id}`, { accept });
      setMsgs((all) => all.map((x) => (x.action?.type === "joint" && x.action.jointId === id ? { ...x, action: { ...x.action, status: r.status } } : x)));
      const more = await api<{ messages: Msg[] }>(`/api/chat/messages?after=${lastId.current}`);
      setMsgs((all) => [...all, ...more.messages.filter((x) => !all.some((y) => y.id === x.id))]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending2(null);
    }
  };
  const showJoint = async (id: string) => {
    if (jointPlan[id]) return setJointPlan(({ [id]: _, ...rest }) => rest);
    const r = await api<{ plan: string; yourPart: string | null }>(`/api/joint/${id}`).catch(() => null);
    if (r) setJointPlan((all) => ({ ...all, [id]: r }));
  };
  const sendWorkout = async (m: Msg) => {
    if (m.action?.type !== "send_workout") return;
    const id = m.action.plannedSessionId;
    setSending2(id);
    setError(null);
    try {
      await api(`/api/garmin/workouts/${id}/send`, {});
      setMsgs((all) => all.map((x) => (x.action?.type === "send_workout" && x.action.plannedSessionId === id ? { ...x, action: { ...x.action, sent: true } } : x)));
      const r = await api<{ messages: Msg[] }>(`/api/chat/messages?after=${lastId.current}`);
      setMsgs((all) => [...all, ...r.messages.filter((x) => !all.some((y) => y.id === x.id))]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending2(null);
    }
  };

  const undo = async (m: Msg) => {
    try {
      await api("/api/chat/undo", { auditId: m.auditId });
      setMsgs((all) => all.map((x) => (x.auditId === m.auditId ? { ...x, undone: true } : x)));
      loadToday();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !("ontouchstart" in window)) {
      e.preventDefault();
      void send();
    }
  };

  let lastDay = "";
  return (
    <div className="chat">
      <header className="chat-head">
        <h1>Coach</h1>
        <button className="icon" aria-label="Settings" onClick={onSettings}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
          </svg>
        </button>
      </header>
      <Tiles today={today} onOpen={onOpen} />

      <div
        className="messages"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        aria-live="polite"
      >
        {hasMore && (
          <button className="secondary earlier" onClick={() => void loadEarlier()}>
            Show earlier messages
          </button>
        )}
        {loaded && !msgs.length && (
          <div className="empty">
            <p>Say hi to your coach. Tell it what you're training for, log a meal, or ask anything.</p>
          </div>
        )}
        {msgs.map((m) => {
          const d = day(m.at);
          const sep = d !== lastDay ? <div className="day-sep">{d}</div> : null;
          lastDay = d;
          if (m.role === "receipt")
            return (
              <div key={m.id}>
                {sep}
                <div className={m.undone ? "receipt undone" : "receipt"}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M5 12l5 5 9-10" />
                  </svg>
                  <span>{m.text}</span>
                  {m.auditId && !m.undone && (
                    <button className="link" onClick={() => void undo(m)}>
                      Undo
                    </button>
                  )}
                  {m.undone && <span className="undone-label">Undone</span>}
                  {m.action?.type === "send_workout" &&
                    (m.action.sent ? (
                      <span className="undone-label">On your watch</span>
                    ) : (
                      <button className="link" disabled={sending2 === m.action.plannedSessionId} onClick={() => void sendWorkout(m)}>
                        {sending2 === m.action.plannedSessionId ? "Sending…" : "Send to watch"}
                      </button>
                    ))}
                  {m.action?.type === "joint" && (
                    <span className="joint-actions">
                      <button className="link" onClick={() => void showJoint((m.action as { jointId: string }).jointId)}>
                        {jointPlan[m.action.jointId] ? "Hide plan" : "See plan"}
                      </button>
                      {m.action.status === "proposed" ? (
                        <>
                          <button className="link" disabled={sending2 === m.action.jointId} onClick={() => void answerJoint(m, true)}>Join</button>
                          <button className="link muted-link" disabled={sending2 === m.action.jointId} onClick={() => void answerJoint(m, false)}>Can't make it</button>
                        </>
                      ) : (
                        <span className="undone-label">{m.action.status === "accepted" ? "Joined" : m.action.status === "declined" ? "Declined" : m.action.status}</span>
                      )}
                    </span>
                  )}
                </div>
                {m.action?.type === "joint" && jointPlan[m.action.jointId] && (
                  <p className="joint-plan">
                    {jointPlan[m.action.jointId]!.plan}
                    {jointPlan[m.action.jointId]!.yourPart ? `\n\nYour part: ${jointPlan[m.action.jointId]!.yourPart}` : ""}
                  </p>
                )}
              </div>
            );
          return (
            <div key={m.id}>
              {sep}
              {m.kind && <span className="kind-label">{KIND_LABEL[m.kind]}</span>}
              <div className={`bubble ${m.role}${m.pending ? " pending" : ""}${m.imageId || m.localImage ? " has-photo" : ""}`}>
                {(m.imageId || m.localImage) && <img className="photo" src={m.localImage ?? `/api/images/${m.imageId}`} alt="Photo you sent" loading="lazy" />}
                {m.role === "assistant" ? <Rich text={m.text} /> : m.text}
                <time>{time(m.at)}</time>
              </div>
            </div>
          );
        })}
        {sending && (
          <div className="bubble assistant typing" aria-label="Coach is typing">
            <span />
            <span />
            <span />
          </div>
        )}
      </div>

      {error && (
        <div className="chat-error" role="alert">
          {error}
        </div>
      )}
      {photo && (
        <div className="photo-preview">
          <img src={photo} alt="Photo to send" />
          <span className="muted small">Add a note (optional), then send.</span>
          <button className="icon" aria-label="Remove photo" onClick={() => setPhoto(null)}>
            ✕
          </button>
        </div>
      )}
      <form className="composer" onSubmit={send}>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => void pickPhoto(e.target.files?.[0])} />
        <button type="button" className="camera" aria-label="Add a photo" onClick={() => fileRef.current?.click()} disabled={sending}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 8h3l2-3h6l2 3h3v11H4z" />
            <circle cx="12" cy="13" r="3.5" />
          </svg>
        </button>
        <label htmlFor="msg" className="sr-only">
          Message the coach
        </label>
        <textarea
          ref={inputRef}
          id="msg"
          rows={1}
          value={text}
          placeholder={photo ? "What is it? (optional)" : "Message your coach"}
          onChange={(e) => {
            setText(e.target.value);
            e.target.style.height = "auto";
            e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`;
          }}
          onKeyDown={onKey}
        />
        <button aria-label="Send" disabled={sending || (!text.trim() && !photo)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      </form>
    </div>
  );
}
