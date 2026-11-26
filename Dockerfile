# Use Node.js 20 LTS; the official slim image keeps the runtime small.
FROM node:20-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY config.js index.js ./
RUN mkdir -p /app/data && chown -R node:node /app

USER node
VOLUME ["/app/data"]
CMD ["npm", "start"]
