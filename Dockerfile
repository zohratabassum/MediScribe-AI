# Stage 1: Build React frontend
FROM node:26-bookworm-slim AS client-builder
WORKDIR /app/client
COPY client/package.json ./
RUN npm install
COPY client/ ./
RUN npm run build

# Stage 2: Build native dependencies & run Express server
FROM node:26-bookworm-slim AS server-runner
WORKDIR /app

# Install curl for healthcheck (sql.js is pure WASM — no native build tools needed)
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

COPY server/package.json ./server/
RUN npm install --prefix server --omit=dev

COPY server/ ./server/
COPY --from=client-builder /app/client/dist ./server/public/

# Ensure persistent SQLite data directory exists
RUN mkdir -p /app/data && chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV PORT=3000
ENV DB_PATH=/app/data/mediscribe.db
ENV DEMO_MODE=true

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://localhost:3000/api/health || exit 1

CMD ["node", "server/server.js"]
