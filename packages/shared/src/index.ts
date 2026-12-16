/** Types and constants shared by api, worker and web. */
export const APP_NAME = "open-coach";

export type Tab = "training" | "diet" | "health";

export interface HealthCheck {
  ok: boolean;
  version: string;
}
