/**
 * The admin dashboard: three static files (HTML, CSS, JS). They hold no data and need no token;
 * the page asks for the admin token and reads /admin/stats with it. Scripts and styles are
 * separate files so helmet's default Content-Security-Policy (no inline script) applies as is.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';

// public/ sits next to src/ and dist/, so the same relative path works from both.
const DIR = fileURLToPath(new URL('../../public/dashboard/', import.meta.url));

const ASSETS: Record<string, { file: string; type: string }> = {
  '/dashboard': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/dashboard/dashboard.css': { file: 'dashboard.css', type: 'text/css; charset=utf-8' },
  '/dashboard/dashboard.js': { file: 'dashboard.js', type: 'text/javascript; charset=utf-8' },
};

export function dashboardRouter(): Router {
  const router = Router();
  // Read once at startup: a missing file fails fast instead of on the first visit.
  const loaded = Object.entries(ASSETS).map(([path, { file, type }]) => ({ path, type, body: readFileSync(`${DIR}${file}`) }));
  for (const asset of loaded) {
    router.get(asset.path, (_req, res) => {
      res.set('content-type', asset.type);
      res.set('cache-control', 'no-cache');
      // The page must not be framed (clickjacking); helmet also sets frame-ancestors 'self'.
      res.set('x-frame-options', 'DENY');
      res.send(asset.body);
    });
  }
  return router;
}
