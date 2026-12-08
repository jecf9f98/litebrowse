# LiteBrowse — lightweight browser for humans + AI
# Fits a 0.5 vCPU / 1 GB RAM free tier (no headless Chromium).
FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000

# Install production deps first (better layer caching).
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

# App source
COPY . .

# Drop privileges (node image ships a `node` user)
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
