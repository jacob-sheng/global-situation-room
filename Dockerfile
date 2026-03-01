FROM node:20-bookworm-slim AS web-build
WORKDIR /app/web

COPY web/package.json web/package-lock.json web/.npmrc ./
RUN npm ci --no-audit --no-fund

COPY web/ ./
RUN npm run build


FROM node:20-bookworm-slim AS server-deps
WORKDIR /app/server

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund


FROM node:20-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app

COPY --from=web-build /app/web/dist ./web/dist
COPY --from=server-deps /app/server/node_modules ./server/node_modules
COPY server/ ./server/

EXPOSE 8080
CMD ["node", "server/index.js"]

