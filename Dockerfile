# syntax=docker/dockerfile:1

# ---- build: compile TypeScript ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx prisma generate && npm run build

# ---- deps: production dependencies only ----
# The Prisma CLI is one of them, so the image can run `prisma migrate deploy` before a release
# (Render's preDeployCommand). Its engine is fetched by @prisma/engines' own install script.
# re2 (custom PII detectors) is a native module: its install script downloads a prebuilt binary
# or compiles it, so the build tools live in this stage only, never in the runtime image.
FROM node:22-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm rebuild @prisma/engines re2 \
  && node -e "new (require('re2'))('a+b').test('aab') || process.exit(1)"

# ---- runtime ----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY prisma ./prisma
COPY package.json prisma.config.ts ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1
# exec form so SIGTERM reaches node directly (graceful shutdown)
CMD ["node", "dist/server.js"]
