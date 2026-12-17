import { useEffect, useState, type FormEvent } from "react";
import { api, errorText } from "./api.ts";

export type ProviderKind = "anthropic" | "openai" | "openai_compatible" | "gemini";
export interface AiStatus {
  configured: boolean;
  /** Owner only: whether others may use the owner's AI. */
  sharing?: boolean;
  /** Others only: whether the owner's AI is there to fall back on. */
  sharedAvailable?: boolean;
  provider?: { kind: ProviderKind; label: string; model: string; baseUrl: string | null; keyHint: string | null; sharedBy?: string | null };
}

type Choice = "anthropic" | "gemini" | "openai" | "ollama" | "other";

const CHOICES: { id: Choice; title: string; text: string }[] = [
  { id: "anthropic", title: "Claude", text: "Recommended. Needs an Anthropic API key; small models cost very little." },
  { id: "gemini", title: "Gemini", text: "Google's free tier works without paying (with daily limits). On the free tier, Google may use your messages to improve its products." },
  { id: "openai", title: "ChatGPT", text: "Needs an OpenAI API key." },
  { id: "ollama", title: "Ollama on this server", text: "Runs on your own server. Free and private, but slower and less capable." },
  { id: "other", title: "Other local model", text: "Any OpenAI-compatible server, such as Ollama or LM Studio on another machine." },
];

const KEY_HELP: Partial<Record<Choice, { url: string; where: string }>> = {
  anthropic: { url: "https://console.anthropic.com/settings/keys", where: "console.anthropic.com → API keys" },
  openai: { url: "https://platform.openai.com/api-keys", where: "platform.openai.com → API keys" },
  gemini: { url: "https://aistudio.google.com/apikey", where: "aistudio.google.com → Get API key" },
};

export function ConnectAI({ first, onDone }: { first: boolean; onDone: (s: AiStatus) => void }) {
  const [ollama, setOllama] = useState<{ baseUrl: string; model: string | null } | null>(null);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [apiKey, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [models, setModels] = useState<string[] | null>(null);
  const [model, setModel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ ollama: { baseUrl: string; model: string | null } | null }>("/api/ai/options").then((o) => setOllama(o.ollama));
  }, []);

  const pick = (c: Choice) => {
    setChoice(c);
    setModels(null);
    setError(null);
    setKey("");
    setBaseUrl(c === "ollama" ? ollama!.baseUrl : c === "other" ? "http://" : "");
  };

  const body = () => {
    const kind: ProviderKind = choice === "anthropic" ? "anthropic" : choice === "openai" ? "openai" : choice === "gemini" ? "gemini" : "openai_compatible";
    return {
      kind,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      ...(kind === "openai_compatible" ? { baseUrl: baseUrl.trim() } : {}),
    };
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const check = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await api<{ models: string[] }>("/api/ai/check", body());
      setModels(r.models);
      setModel(r.models[0] ?? "");
    });
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => onDone(await api<AiStatus>("/api/ai/provider", { ...body(), model }, "PUT")));
  };

  const needsKey = choice === "anthropic" || choice === "openai" || choice === "gemini";
  const help = choice ? KEY_HELP[choice] : undefined;

  return (
    <main className="page">
      <h1>{first ? "Connect your coach" : "Change AI"}</h1>
      <p>The coach needs an AI to talk to. Keys stay encrypted on your server and are never shown again.</p>

      <div className="choices" role="radiogroup" aria-label="AI provider">
        {CHOICES.filter((c) => c.id !== "ollama" || ollama).map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={choice === c.id}
            className={choice === c.id ? "choice selected" : "choice"}
            onClick={() => pick(c.id)}
          >
            <strong>{c.title}</strong>
            <span>{c.text}</span>
          </button>
        ))}
      </div>

      {choice && !models && (
        <form className="card" onSubmit={check}>
          {needsKey && (
            <label>
              API key
              <input type="password" value={apiKey} onChange={(e) => setKey(e.target.value)} autoComplete="off" required />
            </label>
          )}
          {help && (
            <p>
              Create one at <a href={help.url} target="_blank" rel="noreferrer">{help.where}</a>, then paste it here.
            </p>
          )}
          {choice === "other" && (
            <>
              <label>
                Server address
                <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://192.168.1.20:11434/v1" required />
              </label>
              <label>
                API key (if the server needs one)
                <input type="password" value={apiKey} onChange={(e) => setKey(e.target.value)} autoComplete="off" />
              </label>
            </>
          )}
          {choice === "ollama" && <p>Ollama runs next to the app on your server. No key needed.</p>}
          {error && <span className="error" role="alert">{error}</span>}
          <button disabled={busy}>{busy ? "Checking…" : "Check connection"}</button>
        </form>
      )}

      {models && (
        <form className="card" onSubmit={save}>
          <p>Connected. Pick the model the coach uses; the first one is a good, low-cost start{body().kind === "gemini" ? " (for Gemini, the models that answered fastest just now come first)" : ""}.</p>
          <label>
            Model
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </label>
          {error && <span className="error" role="alert">{error}</span>}
          <button disabled={busy || !model}>{busy ? "Saving…" : "Use this model"}</button>
          <button type="button" className="secondary" onClick={() => setModels(null)}>Back</button>
        </form>
      )}
    </main>
  );
}
