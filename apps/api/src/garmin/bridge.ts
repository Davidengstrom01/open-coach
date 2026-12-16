/** Client for the internal Python Garmin bridge (apps/garmin). */

export interface GarminDay {
  date: string;
  sleep_s?: number;
  sleep_score?: number;
  deep_min?: number;
  rem_min?: number;
  awake_min?: number;
  hrv_ms?: number;
  hrv_7d_avg_ms?: number;
  hrv_status?: string;
  hrv_baseline_low?: number;
  hrv_baseline_high?: number;
  resting_hr?: number;
  stress?: number;
  body_battery?: number;
  steps?: number;
  active_kcal?: number;
  readiness?: number;
  readiness_level?: string;
  readiness_note?: string;
  recovery_time_h?: number;
  vo2max?: number;
  training_status?: string;
  acute_load?: number;
  weight_kg?: number;
  body_fat_pct?: number;
  errors?: Record<string, string>;
}

export interface GarminActivity {
  id: string;
  start_local?: string;
  name?: string;
  type?: string;
  duration_s?: number;
  moving_s?: number;
  distance_m?: number;
  avg_hr?: number;
  max_hr?: number;
  calories?: number;
  aerobic_te?: number;
  anaerobic_te?: number;
  training_load?: number;
  avg_speed_ms?: number;
  pool_length_m?: number;
  sets?: { exercise?: string; reps?: number; weight_kg?: number }[];
}

export class GarminBridgeError extends Error {
  constructor(
    public code: "auth" | "rate_limited" | "garmin_unreachable" | "bridge_unreachable" | "bridge_error" | "not_connected" | "missing_credentials" | "missing_code" | string,
    public status = 0,
  ) {
    super(code);
  }
}

/** A workout in plain terms; the bridge turns it into Garmin's format. */
export interface WorkoutStep {
  kind?: "warmup" | "interval" | "recovery" | "rest" | "cooldown" | "other";
  time_s?: number;
  distance_m?: number;
  pace_per_km?: string[];
  pace_per_100m?: string[];
  hr_zone?: number;
  hr_bpm?: number[];
  power_w?: number[];
  note?: string;
  // strength
  exercise?: string;
  sets?: number;
  reps?: number;
  weight_kg?: number;
  rest_s?: number;
  // repeat group
  repeat?: number;
  steps?: WorkoutStep[];
}

export interface WorkoutSpec {
  name: string;
  sport: "running" | "cycling" | "swimming" | "strength" | "cardio" | "hiit" | "mobility" | "yoga";
  description?: string;
  pool_length_m?: number;
  steps: WorkoutStep[];
}

export interface GarminBridge {
  previewWorkout(spec: WorkoutSpec): Promise<{ warnings: string[]; estimated_s: number }>;
  sendWorkout(tokens: string, spec: WorkoutSpec, date: string | null): Promise<{ workout_id: string; scheduled_id: string | null; warnings: string[]; estimated_s: number; tokens: string }>;
  deleteWorkout(tokens: string, workoutId: string): Promise<{ deleted: boolean; tokens: string }>;
  login(email: string, password: string): Promise<{ mfa: true; state: unknown } | { tokens: string; name: string | null }>;
  loginMfa(state: unknown, code: string): Promise<{ tokens: string; name: string | null }>;
  days(tokens: string, dates: string[]): Promise<{ days: GarminDay[]; tokens: string }>;
  activities(tokens: string, start: string, end: string): Promise<{ activities: GarminActivity[]; tokens: string }>;
  route(tokens: string, activityId: string): Promise<{ points: RoutePoint[]; tokens: string }>;
}

/** [lat, lon, elevation m, distance m, seconds from start, heart rate, paused] */
export type RoutePoint = [number, number, number | null, number, number, number | null, 0 | 1];

export class HttpGarminBridge implements GarminBridge {
  constructor(
    private url = process.env.GARMIN_BRIDGE_URL ?? "http://garmin:8001",
    private secret = process.env.GARMIN_BRIDGE_SECRET ?? "",
  ) {}

  private async post<T>(path: string, body: unknown, timeoutMs = 120_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-secret": this.secret },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GarminBridgeError("bridge_unreachable");
    }
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new GarminBridgeError(data.error ?? "bridge_error", res.status);
    return data;
  }

  login(email: string, password: string) {
    return this.post<{ mfa: true; state: unknown } | { tokens: string; name: string | null }>("/login", { email, password });
  }
  loginMfa(state: unknown, code: string) {
    return this.post<{ tokens: string; name: string | null }>("/login/mfa", { state, code });
  }
  days(tokens: string, dates: string[]) {
    return this.post<{ days: GarminDay[]; tokens: string }>("/day", { tokens, dates }, 300_000);
  }
  activities(tokens: string, start: string, end: string) {
    return this.post<{ activities: GarminActivity[]; tokens: string }>("/activities", { tokens, start, end }, 300_000);
  }
  route(tokens: string, activityId: string) {
    return this.post<{ points: RoutePoint[]; tokens: string }>("/activity/route", { tokens, activity_id: activityId }, 120_000);
  }
  previewWorkout(spec: WorkoutSpec) {
    return this.post<{ warnings: string[]; estimated_s: number }>("/workout/preview", { workout: spec }, 30_000);
  }
  sendWorkout(tokens: string, spec: WorkoutSpec, date: string | null) {
    return this.post<{ workout_id: string; scheduled_id: string | null; warnings: string[]; estimated_s: number; tokens: string }>("/workout/send", { tokens, workout: spec, date }, 120_000);
  }
  deleteWorkout(tokens: string, workoutId: string) {
    return this.post<{ deleted: boolean; tokens: string }>("/workout/delete", { tokens, workout_id: workoutId }, 60_000);
  }
}
