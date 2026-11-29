# RODIVA: образ для будь-якого хостингу з Docker (Railway, Fly.io, Koyeb, власний сервер).
# Потрібна змінна DATABASE_URL (PostgreSQL 16+). Див. docs/DEPLOY.md.
FROM node:22-bookworm-slim AS build
WORKDIR /app
# npm ci — точно ті версії, що в package-lock.json (без «тихих» оновлень залежностей під час збирання)
COPY package.json package-lock.json ./
RUN npm ci --include=dev --omit=optional --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --omit=optional

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    AUTO_MIGRATE=true \
    PHOTO_STORAGE=database
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/storage && chown node:node /app/storage
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server/src/main.js"]
