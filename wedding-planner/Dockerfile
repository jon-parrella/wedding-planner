FROM node:22-alpine
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.js store.js ./
COPY public ./public
COPY seed ./seed
# /data is only used when DATABASE_URL is NOT set (file mode, e.g. a Droplet)
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 3000
CMD ["node", "server.js"]
