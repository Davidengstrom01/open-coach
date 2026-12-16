export interface User {
  id: string;
  displayName: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

export async function api<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? data.message ?? "request_failed");
  return data as T;
}

const messages: Record<string, string> = {
  invalid_or_expired: "This code has expired or was already used. Make a new one.",
  name_required: "Enter your name.",
  bad_key: "That key didn't work. Check you copied all of it.",
  unreachable: "Couldn't reach that AI server. Check the address and that it's running.",
  no_models: "Connected, but the server has no models. For Ollama, pull one first.",
  provider_error: "The AI service answered with an error. Try again in a moment.",
  key_required: "Paste your API key.",
  base_url_required: "Enter the server address.",
  unknown_model: "That model isn't available. Pick one from the list.",
  model_required: "Pick a model.",
};

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 429) return "Too many attempts. Wait a few minutes and try again.";
    return messages[e.code] ?? "Something went wrong. Check the details and try again.";
  }
  return "Can't reach the server. Check your connection.";
}
