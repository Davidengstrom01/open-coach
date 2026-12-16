import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, errorText, type User } from "./api.ts";
import { Chat } from "./Chat.tsx";
import { ConnectAI, type AiStatus } from "./ConnectAI.tsx";
import { Dashboard, type Area } from "./Dashboards.tsx";
import { disablePush, enablePush, pushState, type PushState } from "./push.ts";

type View = "chat" | "settings" | Area;
const VIEWS: View[] = ["chat", "settings", "training", "strength", "diet", "health"];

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
  const [info, setInfo] = useState<{ needsName: boolean } | null>(null);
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
    api<{ needsName: boolean }>("/api/pair/inspect", { token })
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
        <p>This phone is now paired with your server. What should the coach call you?</p>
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
      <Notifications />
      <div className="card">
        <h2>AI</h2>
        <p>
          {p.label} · {p.model}
          {p.keyHint && <> · key {p.keyHint}</>}
        </p>
        <button className="secondary" onClick={() => setChanging(true)}>Change</button>
      </div>
      <div className="card">
        <h2>This phone</h2>
        <p>Signing out means pairing again with a code from the server: run <code>docker compose exec api node dist/cli.js pair</code>.</p>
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
