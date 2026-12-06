import type { ComponentCheck } from '../routes/health.js';

export function qdrantCheck(baseUrl: string, apiKey: string | undefined, critical: boolean): ComponentCheck {
  return {
    name: 'qdrant',
    critical,
    check: async (signal) => {
      const headers: Record<string, string> = apiKey ? { 'api-key': apiKey } : {};
      const res = await fetch(new URL('/readyz', baseUrl), { signal, headers });
      if (!res.ok) throw new Error(`qdrant readyz returned ${res.status}`);
      await res.body?.cancel();
    },
  };
}
