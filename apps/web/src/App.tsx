import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import QRCode from "qrcode";
import { api, errorText, type User } from "./api.ts";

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
    <Page title={needsSetup ? "Connect your phone" : "Add this device"}>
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
          <p>On a device that's already signed in, choose <strong>Add a device</strong> and scan the QR code. Or paste the code here. Lost every device? Run <code>docker compose exec api node dist/cli.js pair</code> on the server.</p>
        )}
        <Field label="Code or link" value={code} onChange={setCode} autoComplete="off" />
        <button>Continue</button>
      </form>
    </Page>
  );
}

/** Claim a pairing code; asks for a name when it creates a new person. */
function Pair({ token, onDone }: { token: string; onDone: (u: User) => void }) {
  const [info, setInfo] = useState<{ purpose: string; needsName: boolean } | null>(null);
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
    api<{ purpose: string; needsName: boolean }>("/api/pair/inspect", { token })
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
    <Page title={info.purpose === "setup" ? "Welcome to open-coach" : "You're invited"}>
      <form className="card" onSubmit={claim.submit}>
        <p>{info.purpose === "setup" ? "This phone becomes the owner of your server." : "You get your own account; your goals and data are private to you."} What should the coach call you?</p>
        <Field label="Your name" value={name} onChange={setName} autoComplete="given-name" />
        {claim.error && <span className="error" role="alert">{claim.error}</span>}
        <button disabled={claim.busy}>Start</button>
      </form>
    </Page>
  );
}

function useQr(text: string | null) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!text) return setSrc(null);
    QRCode.toDataURL(text, { margin: 1, width: 480 }).then(setSrc);
  }, [text]);
  return src;
}

function Home({ user, onSignOut }: { user: User; onSignOut: () => void }) {
  return (
    <Page title={`Hi, ${user.displayName}`}>
      <div className="card">
        <h2>Coach</h2>
        <p>The coach chat arrives in the next phase. Your account and devices are ready.</p>
      </div>
      <AddDevice />
      <Devices />
      {user.role === "owner" && <Invite />}
      <button
        className="secondary"
        onClick={async () => {
          await api("/api/auth/logout", {});
          onSignOut();
        }}
      >
        Sign out
      </button>
    </Page>
  );
}

function AddDevice() {
  const [link, setLink] = useState<{ url: string; expiresAt: string } | null>(null);
  const qr = useQr(link?.url ?? null);
  const { submit, error, busy } = useSubmit(
    () => api<{ path: string; expiresAt: string }>("/api/auth/pair", {}),
    (r) => setLink({ url: window.location.origin + r.path, expiresAt: r.expiresAt }),
  );
  return (
    <div className="card">
      <h2>Add a device</h2>
      <p>Scan the code with your phone's camera to sign it in. The code works once and expires in 5 minutes.</p>
      {link && qr && (
        <>
          <img className="qr" src={qr} alt="QR code that signs a new device in" />
          <small>Expires at {new Date(link.expiresAt).toLocaleTimeString()}</small>
        </>
      )}
      {error && <span className="error" role="alert">{error}</span>}
      <button onClick={() => void submit()} disabled={busy}>{link ? "Make a new code" : "Show QR code"}</button>
    </div>
  );
}

interface Device {
  id: string;
  userAgent: string | null;
  createdAt: string;
  current: boolean;
}

function deviceName(ua: string | null) {
  if (!ua) return "Unknown device";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  if (/Linux/.test(ua)) return "Linux";
  return "Browser";
}

function Devices() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const load = useCallback(() => {
    api<{ devices: Device[] }>("/api/auth/devices").then((r) => setDevices(r.devices));
  }, []);
  useEffect(load, [load]);
  return (
    <div className="card">
      <h2>Signed-in devices</h2>
      <div className="list">
        {devices?.map((d) => (
          <div key={d.id} className="row">
            <span>
              {deviceName(d.userAgent)}
              {d.current && " (this device)"}
              <br />
              <small>Since {new Date(d.createdAt).toLocaleDateString()}</small>
            </span>
            {!d.current && (
              <button
                className="secondary"
                aria-label={`Sign out ${deviceName(d.userAgent)}`}
                onClick={async () => {
                  await api(`/api/auth/devices/${encodeURIComponent(d.id)}`, undefined, "DELETE");
                  load();
                }}
              >
                Sign out
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function Invite() {
  const [url, setUrl] = useState<string | null>(null);
  const { submit, error, busy } = useSubmit(
    () => api<{ path: string }>("/api/invites", { role: "athlete" }),
    (r) => setUrl(window.location.origin + r.path),
  );
  return (
    <div className="card">
      <h2>Invite someone</h2>
      <p>They scan the code or open the link, then pick their name. Each person gets private data. Works once, expires in 7 days.</p>
      {url && <InviteQr url={url} />}
      {error && <span className="error" role="alert">{error}</span>}
      <button className="secondary" onClick={() => void submit()} disabled={busy}>Make invite link</button>
    </div>
  );
}

function InviteQr({ url }: { url: string }) {
  const qr = useQr(url);
  return (
    <>
      {qr && <img className="qr" src={qr} alt="QR code that invites a new person" />}
      <span className="mono">{url}</span>
    </>
  );
}
