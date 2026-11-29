FROM node:24-alpine AS build
WORKDIR /src/v2/web
COPY v2/web/package.json v2/web/package-lock.json ./
RUN npm ci
COPY plan-editor.mjs plan-tools.mjs plan-geometry.mjs plans.mjs /src/
COPY v2/web/index.html v2/web/tsconfig.json v2/web/vite.config.ts ./
COPY v2/web/src ./src
COPY v2/web/public ./public
RUN npm run build

FROM nginxinc/nginx-unprivileged:1.28-alpine
COPY v2/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/v2/web/dist /usr/share/nginx/html
EXPOSE 8080
