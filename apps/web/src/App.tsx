import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import QRCode from "qrcode";
import { api, ApiError, errorText, type User } from "./api.ts";

type Boot = { kind: "loading" } | { kind: "setup" } | { kind: "login" } | { kind: "home"; user: User } | { kind: "offline" };

/** Read a one-time token from the URL fragment and remove it from the address bar. */
function takeHashToken(): string | null {
  const t = window.location.hash.slice(1);
  history.replaceState(null, "", window.location.pathname);
  return t || null;
}

export function App() {
  const path = window.location.pathname;
  const [boot, setBoot] = useState<Boot>({ kind: "loading" });
  const [pending] = useState(() => (path === "/pair" || path === "/invite" ? takeHashToken() : null));

  const refresh = useCallback(async () => {
    try {
      const me = await api<{ user: User }>("/api/auth/me");
      setBoot({ kind: "home", user: me.user });
    } catch {
      try {
        const s = await api<{ needsSetup: boolean }>("/api/setup/status");
        setBoot({ kind: s.needsSetup ? "setup" : "login" });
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

  if (path === "/pair" && pending) return <PairClaim token={pending} onDone={signedIn} />;
  if (path === "/invite" && pending) return <InviteAccept token={pending} onDone={signedIn} />;

  switch (boot.kind) {
    case "loading":
      return <Page title="open-coach"><p>Loading…</p></Page>;
    case "offline":
      return <Page title="Can't reach your server"><p>Check that the server is running and that this device can reach it (for example over Tailscale).</p></Page>;
    case "setup":
      return <Setup onDone={signedIn} />;
    case "login":
      return <Login onDone={signedIn} />;
    case "home":
      return <Home user={boot.user} onSignOut={() => setBoot({ kind: "login" })} onChanged={refresh} />;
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
  return { submit, error, busy, setError };
}

function Field(props: { label: string; value: string; onChange: (v: string) => void; type?: string; autoComplete?: string; inputMode?: "numeric" }) {
  return (
    <label>
      {props.label}
      <input
        type={props.type ?? "text"}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        autoComplete={props.autoComplete}
        inputMode={props.inputMode}
        required
      />
    </label>
  );
}

function AccountForm(props: {
  title: string;
  intro: ReactNode;
  extra?: ReactNode;
  submitLabel: string;
  send: (v: { email: string; displayName: string; password: string }) => Promise<{ user: User }>;
  onDone: (u: User) => void;
}) {
  const [email, setEmail] = useState("");
  const [displayName, setName] = useState("");
  const [password, setPassword] = useState("");
  const { submit, error, busy, setError } = useSubmit(() => props.send({ email, displayName, password }), (r) => props.onDone(r.user));
  return (
    <Page title={props.title}>
      <form
        className="card"
        onSubmit={(e) => {
          if (password.length < 10) {
            e.preventDefault();
            setError("Use at least 10 characters for the password.");
            return;
          }
          void submit(e);
        }}
      >
        {props.intro}
        {props.extra}
        <Field label="Your name" value={displayName} onChange={setName} autoComplete="name" />
        <Field label="Email" type="email" value={email} onChange={setEmail} autoComplete="email" />
        <Field label="Password (10+ characters)" type="password" value={password} onChange={setPassword} autoComplete="new-password" />
        {error && <span className="error" role="alert">{error}</span>}
        <button disabled={busy}>{props.submitLabel}</button>
      </form>
    </Page>
  );
}

function Setup({ onDone }: { onDone: (u: User) => void }) {
  const [code, setCode] = useState("");
  return (
    <AccountForm
      title="Set up open-coach"
      intro={<p>Create the owner account for this server. The setup code is printed in the server log, for example with <code>docker compose logs api</code>.</p>}
      extra={<Field label="Setup code" value={code} onChange={setCode} autoComplete="off" />}
      submitLabel="Create owner account"
      send={(v) => api("/api/setup", { ...v, setupCode: code })}
      onDone={onDone}
    />
  );
}

function InviteAccept({ token, onDone }: { token: string; onDone: (u: User) => void }) {
  return (
    <AccountForm
      title="You're invited"
      intro={<p>Create your account on this open-coach server. Your goals and data are private to you.</p>}
      submitLabel="Create account"
      send={(v) => api("/api/invites/accept", { ...v, token })}
      onDone={onDone}
    />
  );
}

function Login({ onDone }: { onDone: (u: User) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [needsTotp, setNeedsTotp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ user: User }>("/api/auth/login", { email, password, ...(needsTotp ? { totp } : {}) });
      onDone(r.user);
    } catch (err) {
      if (err instanceof ApiError && err.code === "totp_required") setNeedsTotp(true);
      else setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Page title="Sign in">
      <form className="card" onSubmit={onSubmit}>
        <Field label="Email" type="email" value={email} onChange={setEmail} autoComplete="username" />
        <Field label="Password" type="password" value={password} onChange={setPassword} autoComplete="current-password" />
        {needsTotp && <Field label="6-digit code from your authenticator app" value={totp} onChange={setTotp} autoComplete="one-time-code" inputMode="numeric" />}
        {error && <span className="error" role="alert">{error}</span>}
        <button disabled={busy}>Sign in</button>
        <p>On a new phone? Open <strong>Add a device</strong> on a signed-in device and scan the QR code instead.</p>
      </form>
    </Page>
  );
}

function PairClaim({ token, onDone }: { token: string; onDone: (u: User) => void }) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ user: User }>("/api/auth/pair/claim", { token })
      .then((r) => onDone(r.user))
      .catch((e) => setError(errorText(e)));
  }, [token, onDone]);
  return (
    <Page title="Adding this device">
      {error ? <p className="error" role="alert">{error}</p> : <p>Signing you in…</p>}
      {error && <a className="button" href="/">Go to sign in</a>}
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

function Home({ user, onSignOut, onChanged }: { user: User; onSignOut: () => void; onChanged: () => void }) {
  return (
    <Page title={`Hi, ${user.displayName}`}>
      <div className="card">
        <h2>Coach</h2>
        <p>The coach chat arrives in the next phase. Your account and devices are ready.</p>
      </div>
      <AddDevice />
      <Security user={user} onChanged={onChanged} />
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

function Security({ user, onChanged }: { user: User; onChanged: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const qr = useQr(setup?.uri ?? null);
  const start = useSubmit(() => api<{ secret: string; uri: string }>("/api/auth/totp/setup", {}), setSetup);
  const enable = useSubmit(() => api("/api/auth/totp/enable", { code }), () => {
    setSetup(null);
    onChanged();
  });
  if (user.totpEnabled)
    return (
      <div className="card">
        <h2>Two-step sign-in</h2>
        <p>On. Signing in needs your password and a code from your authenticator app.</p>
      </div>
    );
  return (
    <div className="card">
      <h2>Two-step sign-in</h2>
      {!setup ? (
        <>
          <p>Recommended if your server can be reached from the internet. Uses any authenticator app.</p>
          {start.error && <span className="error" role="alert">{start.error}</span>}
          <button className="secondary" onClick={() => void start.submit()} disabled={start.busy}>Turn on</button>
        </>
      ) : (
        <form onSubmit={enable.submit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <p>Scan this with your authenticator app, then enter the 6-digit code it shows.</p>
          {qr && <img className="qr" src={qr} alt="QR code for your authenticator app" />}
          <span className="mono">{setup.secret}</span>
          <Field label="6-digit code" value={code} onChange={setCode} autoComplete="one-time-code" inputMode="numeric" />
          {enable.error && <span className="error" role="alert">{enable.error}</span>}
          <button disabled={enable.busy}>Confirm</button>
        </form>
      )}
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
      <p>Each person gets their own account and private data. The link works once and expires in 7 days.</p>
      {url && <span className="mono">{url}</span>}
      {error && <span className="error" role="alert">{error}</span>}
      <button className="secondary" onClick={() => void submit()} disabled={busy}>Make invite link</button>
    </div>
  );
}
