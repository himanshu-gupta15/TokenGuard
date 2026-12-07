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
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          // Browsers ignore HSTS on plain http, so this is safe in development.
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // payment: Razorpay Checkout (billing page) may use the Payment Request API for UPI and cards.
          { key: "Permissions-Policy", value: 'camera=(), microphone=(), geolocation=(), payment=(self "https://api.razorpay.com" "https://checkout.razorpay.com"), usb=(), interest-cohort=()' },
          // Firebase's sign-in popup talks back to this window through window.opener.
          { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
        ],
      },
    ];
  },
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
