import "server-only";
import { gatewayUrl } from "./gateway";

export interface DemoConfig {
  enabled: true;
  models: string[];
  max_tokens: number;
  max_prompt_chars: number;
  requests_per_minute: number;
  requests_per_day: number;
}

const isDemoConfig = (v: unknown): v is DemoConfig => {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  return c.enabled === true && Array.isArray(c.models) && c.models.every((m) => typeof m === "string") && ["max_tokens", "max_prompt_chars", "requests_per_minute", "requests_per_day"].every((k) => typeof c[k] === "number");
};

/** The public demo's limits, or null when the gateway has no demo (or cannot be reached). Cached for a minute. */
export async function demoConfig(): Promise<DemoConfig | null> {
  try {
    const res = await fetch(`${gatewayUrl()}/api/demo`, { next: { revalidate: 60 }, signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return isDemoConfig(body) ? body : null;
  } catch {
    return null;
  }
}
