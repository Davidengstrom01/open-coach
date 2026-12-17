export interface User {
  id: string;
  displayName: string;
  role?: "owner" | "member";
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public data?: Record<string, unknown>,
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
  if (!res.ok) throw new ApiError(res.status, data.error ?? data.message ?? "request_failed", data);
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
  ai_bad_key: "The AI rejected the key. Update it in settings.",
  ai_rate_limited: "The AI is busy (rate limit). Try again in a minute.",
  ai_model_unavailable: "That AI model isn't available any more. Pick another one in settings (gear → AI → Change).",
  ai_no_credits: "Your AI account is out of credits. Add credit with the provider, or switch AI in settings (for Gemini: a key from a project without billing uses the free tier).",
  ai_unreachable: "Couldn't reach the AI. Check the connection or that your local model is running.",
  ai_error: "The AI had a problem answering. Try again.",
  no_ai: "Connect an AI in settings first.",
  ai_cant_see_images: "Your AI can't look at photos. Switch to Gemini or Claude in settings (gear → AI), or describe the food instead.",
  bad_image: "That photo couldn't be used. Try another one.",
  busy: "Still answering your last message.",
  cannot_undo: "That was already undone.",
  garmin_auth: "Garmin didn't accept that. Check the email, password or code.",
  garmin_rate_limited: "Garmin is limiting sign-ins right now. Wait a few minutes and try again.",
  garmin_garmin_unreachable: "Couldn't reach Garmin. Try again in a moment.",
  garmin_bridge_unreachable: "The Garmin service on your server isn't running. Run the installer again.",
  garmin_mfa_expired: "That code request expired. Sign in again.",
  garmin_not_connected: "Garmin isn't connected.",
  garmin_not_prepared: "Ask the coach to prepare this workout for your watch first.",
  garmin_unknown_exercise: "Garmin doesn't know one of the exercises. Ask the coach to rename it.",
  garmin_upload_failed: "Garmin didn't accept the workout. Ask the coach to simplify it and try again.",
};

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 429) return "Too many attempts. Wait a few minutes and try again.";
    return messages[e.code] ?? "Something went wrong. Check the details and try again.";
  }
  return "Can't reach the server. Check your connection.";
}
