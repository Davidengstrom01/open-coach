import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import QRCode from "qrcode";
import { api, errorText, type User } from "./api.ts";
import { Chat } from "./Chat.tsx";
import { ConnectAI, type AiStatus } from "./ConnectAI.tsx";
import { Dashboard, type Area } from "./Dashboards.tsx";
import { disablePush, enablePush, pushState, type PushState } from "./push.ts";

type View = "chat" | "settings" | Area;
const VIEWS: View[] = ["chat", "settings", "goals", "training", "strength", "diet", "health", "friends"];

/** In-app views live in the URL hash (#training), so the phone's back button and links work. */
function useView() {
  const read = (): View => {
    const v = location.hash.slice(1) as View;
    return VIEWS.includes(v) ? v : "chat";
  };
  const [view, setView] = useState<View>(read);
  useEffect(() => {
    const onChange = () => setView(read());
    addEventListener("hashchange", onChange);
    return () => removeEventListener("hashchange", onChange);
  }, []);
  const go = (v: View) => {
    if (v === view) return;
    // Going back to the chat from a view we opened: step back, so Back doesn't return to it.
    if (v === "chat" && (history.state as { inApp?: boolean } | null)?.inApp) history.back();
    else if (v === "chat") history.replaceState(null, "", location.pathname);
    else history.pushState({ inApp: true }, "", `#${v}`);
    setView(v);
  };
  return [view, go] as const;
}

type Boot = { kind: "loading" } | { kind: "welcome"; needsSetup: boolean } | { kind: "home"; user: User } | { kind: "offline" };

/** Read a one-time token from the URL fragment and remove it from the address bar. */
function takeHashToken(): string | null {
  const t = window.location.hash.slice(1);
  history.replaceState(null, "", window.location.pathname);
  return t || null;
}

export function App() {
  const [boot, setBoot] = useState<Boot>({ kind: "loading" });
  const [pending] = useState(() => (window.location.pathname === "/pair" ? takeHashToken() : null));

  const refresh = useCallback(async () => {
    try {
      const me = await api<{ user: User }>("/api/auth/me");
      setBoot({ kind: "home", user: me.user });
    } catch {
      try {
        const s = await api<{ needsSetup: boolean }>("/api/setup/status");
        setBoot({ kind: "welcome", needsSetup: s.needsSetup });
      } catch {
        setBoot({ kind: "offline" });
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signedIn = (user: User) => {
    history.replaceState(null, "", "/");
    setBoot({ kind: "home", user });
  };

  if (pending && boot.kind !== "home") return <Pair token={pending} onDone={signedIn} />;

  switch (boot.kind) {
    case "loading":
      return <Page title="open-coach"><p>Loading…</p></Page>;
    case "offline":
      return <Page title="Can't reach your server"><p>Check that the server is running and that this device can reach it (for example over Tailscale).</p></Page>;
    case "welcome":
      return <Welcome needsSetup={boot.needsSetup} onDone={signedIn} />;
    case "home":
      return <Home user={boot.user} onSignOut={refresh} />;
  }
}

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="page">
      <h1>{title}</h1>
      {children}
    </main>
  );
}

function useSubmit<T>(fn: () => Promise<T>, onOk: (v: T) => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onOk(await fn());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return { submit, error, busy };
}

function Field(props: { label: string; value: string; onChange: (v: string) => void; autoComplete?: string }) {
  return (
    <label>
      {props.label}
      <input value={props.value} onChange={(e) => props.onChange(e.target.value)} autoComplete={props.autoComplete} required />
    </label>
  );
}

/** Not signed in: the only way in is a pairing code (QR or pasted). */
function Welcome({ needsSetup, onDone }: { needsSetup: boolean; onDone: (u: User) => void }) {
  const [code, setCode] = useState("");
  const [token, setToken] = useState<string | null>(null);
  if (token) return <Pair token={token} onDone={onDone} />;
  const fromInput = () => {
    const v = code.trim();
    return v.includes("#") ? v.slice(v.indexOf("#") + 1) : v;
  };
  return (
    <Page title={needsSetup ? "Connect your phone" : "Sign in this phone"}>
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          if (fromInput()) setToken(fromInput());
        }}
      >
        {needsSetup ? (
          <p>Your server printed a QR code when it started. Scan it with your phone's camera, or paste the code or link here. Missing it? Run <code>docker compose logs api</code> on the server.</p>
        ) : (
          <p>To sign this phone in, run <code>docker compose exec api node dist/cli.js pair</code> on your server and scan the QR code, or paste the code here. Your previous phone will be signed out.</p>
        )}
        <Field label="Code or link" value={code} onChange={setCode} autoComplete="off" />
        <button>Continue</button>
      </form>
    </Page>
  );
}

/** Claim a pairing code; asks for a name when it creates a new person. */
function Pair({ token, onDone }: { token: string; onDone: (u: User) => void }) {
  const [info, setInfo] = useState<{ needsName: boolean; invitedBy?: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const claim = useSubmit(
    () => api<{ user: User }>("/api/pair/claim", { token, ...(info?.needsName ? { displayName: name } : {}) }),
    (r) => onDone(r.user),
  );
  const started = useRef(false);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    // A code works once: never claim it twice (StrictMode runs effects twice in dev).
    if (started.current) return;
    started.current = true;
    api<{ needsName: boolean; invitedBy?: string | null }>("/api/pair/inspect", { token })
      .then((i) => {
        setInfo(i);
        if (!i.needsName) return api<{ user: User }>("/api/pair/claim", { token }).then((r) => done.current(r.user));
      })
      .catch((e) => setError(errorText(e)));
  }, [token]);

  if (error)
    return (
      <Page title="That code didn't work">
        <p className="error" role="alert">{error}</p>
        <a className="button" href="/">Try another code</a>
      </Page>
    );
  if (!info?.needsName) return <Page title="Signing in"><p>One moment…</p></Page>;
  return (
    <Page title="Welcome to open-coach">
      <form className="card" onSubmit={claim.submit}>
        <p>
          {info.invitedBy
            ? `${info.invitedBy} invited you. You'll get your own coach: nobody else on this server can see your chat or your data. What should the coach call you?`
            : "This phone is now paired with your server. What should the coach call you?"}
        </p>
        <Field label="Your name" value={name} onChange={setName} autoComplete="given-name" />
        {claim.error && <span className="error" role="alert">{claim.error}</span>}
        <button disabled={claim.busy}>Start</button>
      </form>
    </Page>
  );
}

function Home({ user, onSignOut }: { user: User; onSignOut: () => void }) {
  const [ai, setAi] = useState<AiStatus | null>(null);
  const [changing, setChanging] = useState(false);
  const [view, go] = useView();
  const [draft, setDraft] = useState<string | undefined>();
  useEffect(() => {
    api<AiStatus>("/api/ai/status").then(setAi);
  }, []);

  if (!ai) return <Page title="open-coach"><p>Loading…</p></Page>;
  if (!ai.configured || changing)
    return (
      <ConnectAI
        first={!ai.configured}
        onDone={(s) => {
          setAi(s);
          setChanging(false);
        }}
      />
    );

  if (view === "chat") return <Chat onSettings={() => go("settings")} onOpen={go} draft={draft} />;
  if (view !== "settings")
    return (
      <Dashboard
        area={view}
        onBack={() => go("chat")}
        onAsk={(text) => {
          setDraft(text);
          go("chat");
        }}
      />
    );

  const p = ai.provider!;
  return (
    <Page title="Settings">
      <button className="secondary" onClick={() => go("chat")}>Back to the chat</button>
      <div className="card">
        <h2>{user.displayName}</h2>
        <p>Reminders, goals and targets are changed by asking the coach in the chat.</p>
      </div>
      <Garmin />
      <Notifications />
      <People />
      <Sharing />
      <Calendar />
      <MapPrivacy />
      <div className="card">
        <h2>AI</h2>
        {p.sharedBy ? (
          <>
            <p>Using {p.sharedBy}'s AI: {p.label} · {p.model}. {p.sharedBy} pays for it; nobody sees your messages but the AI.</p>
            <button className="secondary" onClick={() => setChanging(true)}>Use my own AI instead</button>
          </>
        ) : (
          <>
            <p>
              {p.label} · {p.model}
              {p.keyHint && <> · key {p.keyHint}</>}
            </p>
            <div className="row">
              <button className="secondary" onClick={() => setChanging(true)}>Change</button>
              {ai.sharedAvailable && (
                <button className="secondary" onClick={() => void api<AiStatus>("/api/ai/provider", undefined, "DELETE").then(setAi)}>Use the shared AI</button>
              )}
            </div>
          </>
        )}
        {ai.sharing !== undefined && (
          <label className="check">
            <input type="checkbox" checked={ai.sharing} onChange={(e) => void api<AiStatus>("/api/ai/sharing", { share: e.target.checked }, "PUT").then(setAi)} />
            Let people without their own AI use mine. You pay for their messages; your key is never shown to them.
          </label>
        )}
      </div>
      <div className="card">
        <h2>This phone</h2>
        <p>Signing out means pairing again with a code from the server: whoever runs it can type <code>docker compose exec api node dist/cli.js pair {user.displayName}</code>.</p>
        <button
          className="secondary"
          onClick={async () => {
            if (!confirm("Sign out? You'll need a new code from the server to sign in again.")) return;
            await api("/api/auth/logout", {});
            onSignOut();
          }}
        >
          Sign out
        </button>
      </div>
    </Page>
  );
}

interface Person { id: string; displayName: string; role: string; invitedBy: string | null; joined: string; isMe: boolean }

/** Everyone on this server, invites, and (for the owner) removing people. */
interface FriendsState {
  friends: { id: string; name: string }[];
  incoming: { requestId: string; userId: string; name: string }[];
  outgoing: { requestId: string; userId: string; name: string }[];
  sharing: { goals: boolean; events: boolean; training: boolean; joint: boolean };
}

/** What you share with friends, all off until switched on. */
function Sharing() {
  const [f, setF] = useState<FriendsState | null>(null);
  useEffect(() => {
    api<FriendsState>("/api/friends").then(setF, () => setF(null));
  }, []);
  if (!f) return null;
  const set = async (k: keyof FriendsState["sharing"], v: boolean) => {
    const next = { ...f.sharing, [k]: v };
    setF({ ...f, sharing: await api<FriendsState["sharing"]>("/api/friends/sharing", next, "PUT") });
  };
  const rows: [keyof FriendsState["sharing"], string, string][] = [
    ["goals", "Goals and progress", "goal titles, sub-goals and how far along you are"],
    ["events", "Events and races", "dates, priorities and results"],
    ["training", "Training summary", "sessions and minutes per week, and recent sessions (no notes or health data)"],
    ["joint", "Allow joint workouts", "a friend's coach may use your goals, exercise targets and recent sessions to build a session for you both; nothing extra shows on your profile"],
  ];
  return (
    <div className="card">
      <h2>Share with friends</h2>
      <p>Only friends see this, and only what you switch on. Your chat, health and food are never shared.</p>
      {rows.map(([k, label, what]) => (
        <label key={k} className="check">
          <input type="checkbox" checked={f.sharing[k]} onChange={(e) => void set(k, e.target.checked)} />
          <span><strong className="ink">{label}</strong>: {what}</span>
        </label>
      ))}
    </div>
  );
}

function People() {
  const [d, setD] = useState<{ canRemove: boolean; people: Person[] } | null>(null);
  const [fr, setFr] = useState<FriendsState | null>(null);
  const loadFriends = () => api<FriendsState>("/api/friends").then(setFr, () => setFr(null));
  useEffect(() => {
    void loadFriends();
  }, []);
  const friendAct = async (fn: () => Promise<unknown>) => {
    setMsg(null);
    await fn().then(loadFriends, (e) => setMsg(errorText(e)));
  };
  const [invite, setInvite] = useState<{ url: string; qr: string; expiresAt: string } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api<{ canRemove: boolean; people: Person[] }>("/api/people").then(setD, (e) => setMsg(errorText(e)));
  useEffect(() => {
    void load();
  }, []);
  const makeInvite = async () => {
    setMsg(null);
    try {
      const r = await api<{ path: string; expiresAt: string }>("/api/invites", {});
      const url = `${location.origin}${r.path}`;
      setInvite({ url, qr: await QRCode.toDataURL(url, { margin: 1, width: 240 }), expiresAt: r.expiresAt });
    } catch (e) {
      setMsg(errorText(e));
    }
  };
  const remove = async (p: Person) => {
    if (!confirm(`Remove ${p.displayName}? Their account, chat and all their data are deleted for good.`)) return;
    await api(`/api/people/${p.id}`, undefined, "DELETE").then(load, (e) => setMsg(errorText(e)));
  };
  return (
    <div className="card">
      <h2>People</h2>
      <p>Everyone has their own coach and data. Nobody sees anyone else's unless they share it with friends (below). To join, people need to be on your Tailscale network and scan an invite.</p>
      {d && (
        <ul className="list">
          {d.people.map((p) => (
            <li key={p.id} className="list-row static">
              <span className="list-main">
                <strong>{p.displayName}{p.isMe ? " (you)" : ""}</strong>
                <span className="muted">{p.role === "owner" ? "Owner" : p.invitedBy ? `Invited by ${p.invitedBy}` : "Member"}</span>
              </span>
              {!p.isMe && fr && (() => {
                const incoming = fr.incoming.find((r) => r.userId === p.id);
                if (fr.friends.some((x) => x.id === p.id))
                  return <button className="secondary small-btn" onClick={() => confirm(`Stop being friends with ${p.displayName}?`) && void friendAct(() => api(`/api/friends/${p.id}`, undefined, "DELETE"))}>Friends ✓</button>;
                if (incoming)
                  return (
                    <span className="row">
                      <button className="small-btn" onClick={() => void friendAct(() => api(`/api/friends/requests/${incoming.requestId}`, { accept: true }))}>Accept</button>
                      <button className="secondary small-btn" onClick={() => void friendAct(() => api(`/api/friends/requests/${incoming.requestId}`, { accept: false }))}>Decline</button>
                    </span>
                  );
                if (fr.outgoing.some((r) => r.userId === p.id))
                  return <button className="secondary small-btn" onClick={() => void friendAct(() => api(`/api/friends/${p.id}`, undefined, "DELETE"))}>Requested</button>;
                return <button className="secondary small-btn" onClick={() => void friendAct(() => api(`/api/friends/${p.id}`, {}))}>Add friend</button>;
              })()}
              {d.canRemove && !p.isMe && <button className="secondary danger small-btn" onClick={() => void remove(p)}>Remove</button>}
            </li>
          ))}
        </ul>
      )}
      {invite ? (
        <div className="invite">
          <img src={invite.qr} alt="Invite QR code" width={200} height={200} />
          <p className="small">Let the new person scan this with their phone camera, or send them the link. It works once, until {new Date(invite.expiresAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}.</p>
          <div className="row">
            <button className="secondary" onClick={() => navigator.clipboard.writeText(invite.url).then(() => setMsg("Link copied."), () => setMsg(invite.url))}>Copy link</button>
            <button className="secondary" onClick={() => setInvite(null)}>Done</button>
          </div>
        </div>
      ) : (
        <button onClick={() => void makeInvite()}>Invite someone</button>
      )}
      {msg && <p className="small">{msg}</p>}
    </div>
  );
}

/** How much of each route's start and end to hide on maps. */
function MapPrivacy() {
  const [m, setM] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    api<{ meters: number }>("/api/settings/route-privacy").then((r) => setM(r.meters), (e) => setMsg(errorText(e)));
  }, []);
  const choose = async (meters: number) => {
    setMsg(null);
    try {
      setM((await api<{ meters: number }>("/api/settings/route-privacy", { meters }, "PUT")).meters);
    } catch (e) {
      setMsg(errorText(e));
    }
  };
  return (
    <div className="card">
      <h2>Route maps</h2>
      <p>Hide the start and end of every route, so a map never shows where you live. Maps use OpenStreetMap: your phone loads the map of the area you look at from their servers.</p>
      <label>
        Hide at each end
        <select value={m ?? ""} disabled={m == null} onChange={(e) => void choose(Number(e.target.value))}>
          <option value={0}>Nothing</option>
          <option value={100}>100 m</option>
          <option value={200}>200 m</option>
          <option value={500}>500 m</option>
        </select>
      </label>
      {msg && <p className="error">{msg}</p>}
    </div>
  );
}

/** A private calendar feed of planned sessions, events and season phases. */
function Calendar() {
  const [path, setPath] = useState<string | null | undefined>(undefined);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ path: string | null }>("/api/calendar").then((r) => setPath(r.path), (e) => setMsg(errorText(e)));
  }, []);
  const act = async (action: "enable" | "reset" | "disable") => {
    setBusy(true);
    setMsg(null);
    try {
      setPath((await api<{ path: string | null }>("/api/calendar", { action })).path);
      if (action === "reset") setMsg("New link made. The old one no longer works: subscribe again with this one.");
    } catch (e) {
      setMsg(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const https = path ? `${location.origin}${path}` : "";
  const webcal = https.replace(/^https?:/, "webcal:");
  return (
    <div className="card">
      <h2>Calendar</h2>
      {path === undefined && !msg && <p>Checking…</p>}
      {path === null && (
        <>
          <p>See planned sessions, events and season phases in your phone's calendar. It updates as the coach changes the plan.</p>
          <button disabled={busy} onClick={() => void act("enable")}>Turn on calendar</button>
        </>
      )}
      {path && (
        <>
          <p>Tap to subscribe in your calendar app. The link is private: anyone who has it can see your training plan.</p>
          <a className="button" href={webcal}>Add to calendar</a>
          <div className="row">
            <button
              className="secondary"
              onClick={() => navigator.clipboard.writeText(https).then(() => setMsg("Link copied."), () => setMsg(https))}
            >
              Copy link
            </button>
            <button className="secondary" disabled={busy} onClick={() => confirm("Make a new link? The old one stops working.") && void act("reset")}>New link</button>
            <button className="secondary" disabled={busy} onClick={() => void act("disable")}>Turn off</button>
          </div>
          <p className="small">
            The calendar app fetches the link itself, so it must reach your server: with Tailscale, phone calendars work while Tailscale is on, but Google Calendar on the web can't. On Android, use an app such as ICSx⁵.
          </p>
        </>
      )}
      {msg && <p className="small">{msg}</p>}
    </div>
  );
}

function Notifications() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    pushState().then(setState, () => setState("unsupported"));
  }, []);
  const run = async (fn: () => Promise<PushState>) => {
    setBusy(true);
    setMsg(null);
    try {
      setState(await fn());
    } catch (e) {
      setMsg(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card">
      <h2>Notifications</h2>
      {state === null && <p>Checking…</p>}
      {state === "needs-install" && <p>On iPhone, notifications work once the app is on your home screen: Share, then Add to Home Screen, and open it from there.</p>}
      {state === "unsupported" && <p>This browser can't show notifications from the app.</p>}
      {state === "denied" && <p>Notifications are blocked for this app. Allow them in your phone's settings, then come back here.</p>}
      {state === "off" && (
        <>
          <p>Get the morning plan, the evening follow-up and your reminders as notifications.</p>
          <button disabled={busy} onClick={() => void run(enablePush)}>Turn on notifications</button>
        </>
      )}
      {state === "on" && (
        <>
          <p>On. The coach's check-ins arrive as notifications on this phone.</p>
          <div className="row">
            <button
              className="secondary"
              disabled={busy}
              onClick={async () => {
                setMsg(null);
                const r = await api<{ sent: number }>("/api/push/test", {}).catch((e) => (setMsg(errorText(e)), null));
                if (r) setMsg(r.sent ? "Sent. It should arrive in a few seconds." : "Nothing was sent; try turning notifications off and on.");
              }}
            >
              Send a test
            </button>
            <button className="secondary" disabled={busy} onClick={() => void run(disablePush)}>Turn off</button>
          </div>
        </>
      )}
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}

interface GarminStatus {
  connected: boolean;
  name?: string | null;
  lastSyncAt?: string | null;
  lastSyncSummary?: string | null;
  lastError?: string | null;
  syncing?: boolean;
  mfaPending?: boolean;
}

function Garmin() {
  const [status, setStatus] = useState<GarminStatus | null>(null);
  const [step, setStep] = useState<"idle" | "login" | "mfa">("idle");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => {
    api<GarminStatus>("/api/garmin/status").then(setStatus, () => setStatus({ connected: false }));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    if (!status?.syncing) return;
    const t = setTimeout(load, 4000);
    return () => clearTimeout(t);
  }, [status, load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const login = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await api<{ mfa?: boolean; connected?: boolean }>("/api/garmin/login", { email, password });
      setPassword("");
      if (r.mfa) setStep("mfa");
      else {
        setStep("idle");
        load();
      }
    });
  };
  const mfa = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api("/api/garmin/mfa", { code });
      setCode("");
      setStep("idle");
      load();
    });
  };

  const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "not yet");
  return (
    <div className="card">
      <h2>Garmin</h2>
      {!status && <p>Checking…</p>}
      {status?.connected && step === "idle" && (
        <>
          <p>
            Connected{status.name ? ` as ${status.name}` : ""}. Sleep, HRV, readiness and workouts sync every 30 minutes and before the morning plan.
          </p>
          <p className="muted">
            {status.syncing ? "Syncing now…" : `Last sync ${when(status.lastSyncAt)}${status.lastSyncSummary ? ` · ${status.lastSyncSummary}` : ""}`}
          </p>
          {status.lastError === "auth" && <p className="error">Garmin needs you to sign in again.</p>}
          {status.lastError && status.lastError !== "auth" && <p className="error">The last sync failed ({status.lastError.replace(/_/g, " ")}). It will try again.</p>}
          <div className="row">
            <button
              className="secondary"
              disabled={busy || status.syncing}
              onClick={() =>
                void run(async () => {
                  const r = await api<{ newWorkouts: number }>("/api/garmin/sync", {});
                  setMsg(r.newWorkouts ? `Synced: ${r.newWorkouts} new ${r.newWorkouts === 1 ? "workout" : "workouts"}.` : "Synced. Nothing new.");
                  load();
                })
              }
            >
              Sync now
            </button>
            {status.lastError === "auth" ? (
              <button onClick={() => setStep("login")}>Sign in again</button>
            ) : (
              <button
                className="secondary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    if (!confirm("Disconnect Garmin? Data already synced stays.")) return;
                    await api("/api/garmin", undefined, "DELETE");
                    load();
                  })
                }
              >
                Disconnect
              </button>
            )}
          </div>
        </>
      )}
      {status && !status.connected && step === "idle" && (
        <>
          <p>Connect your Garmin account so sleep, HRV, readiness and workouts arrive on their own.</p>
          <button onClick={() => setStep("login")}>Connect Garmin</button>
        </>
      )}
      {step === "login" && (
        <form onSubmit={login} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <p>Your Garmin Connect sign-in. The password goes to Garmin once and is not stored; your server keeps Garmin's login token, encrypted.</p>
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </label>
          <div className="row">
            <button disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
            <button type="button" className="secondary" onClick={() => setStep("idle")}>Cancel</button>
          </div>
          <p className="muted small">Garmin has no official app API for personal use; this uses the same sign-in as Garmin Connect's website, so it can stop working if Garmin changes it.</p>
        </form>
      )}
      {step === "mfa" && (
        <form onSubmit={mfa} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <p>Garmin sent a code (by email or your authenticator app). Enter it here.</p>
          <label>
            Code
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required />
          </label>
          <button disabled={busy}>{busy ? "Checking…" : "Confirm"}</button>
        </form>
      )}
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}
