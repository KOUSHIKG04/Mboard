# Matka Board: one long-running Node process that keeps reading the source.
FROM node:22-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=5173 \
    DATA_DIR=/data \
    TRUST_PROXY=1

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY src ./src
COPY public ./public
COPY server.js ./

# results history, settings, admin password hash and logs live here
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node

EXPOSE 5173
HEALTHCHECK --interval=60s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -qO- http://127.0.0.1:5173/healthz >/dev/null || exit 1

CMD ["node", "server.js"]
