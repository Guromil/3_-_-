FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /data && chown node:node /data
COPY --chown=node:node *.mjs app.js index.html style.css management.css ./
USER node
ENV ENERGY_HOST=0.0.0.0 ENERGY_PORT=3010 ENERGY_DB=/data/energy.sqlite
EXPOSE 3010
CMD ["node", "server.mjs", "--demo", "--auth"]
