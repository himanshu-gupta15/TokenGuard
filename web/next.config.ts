import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// This folder is the app's root (the repo root has its own lockfile for the gateway).
const root = fileURLToPath(new URL(".", import.meta.url));

/**
 * The browser only ever talks to this origin: /api/* is proxied to the gateway at request time
 * by src/app/api/[...path]/route.ts (GATEWAY_URL is read at runtime, not baked into the build).
 */
const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: root,
  poweredByHeader: false,
  // Server-sent events from the playground must not be buffered by compression.
  compress: false,
  turbopack: {
    root,
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
